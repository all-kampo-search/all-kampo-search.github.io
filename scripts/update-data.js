/**
 * 全漢方製薬会社 KEGG公式添付文書 巡回・同期スクリプト（Cheerio完全DOMパーサー版）
 * - 曜日ごとの7日間ローテーション定期巡回（JST基準）＋ 全件一括修復モード（--all）対応
 * - 医療用医薬品：japic_med（効能・用法・使用上の注意全セクション）＋ japic_med_product（構成生薬・分量・エキス量・添加剤・剤形）の2ページを完全解析
 * - 一般用医薬品（OTC）：japic_otc の成分テーブル・添加物・効能・用法・使用上の注意（兄弟DOM全収集）を完全解析
 * - WAF（403/429/503）検知時の自動クールダウン＆リトライ、中断再開キャッシュ対応
 * - data.json と js/data.js（kampoData / window.__KAMPO_DATA__ 両対応）を完全同期保存
 *
 * 使い方:
 *   node update-data.js                        # 本日（JST）の曜日ローテーションを実行
 *   node update-data.js --day=1                # 指定曜日（0:日〜6:土）を実行
 *   node update-data.js --all                  # 全KEGG対象品目を一括巡回・修復
 *   node update-data.js --company=tsumura,kotaro
 *   node update-data.js --code=00005217,K1809000010 --dry-run
 *   node update-data.js --all --use-cache --delay=350
 */

const fs = require('fs');
const path = require('path');
const cheerio = require('cheerio');

const dataJsonPath = path.join(__dirname, '../data.json');
const jsDataPath = path.join(__dirname, '../js/data.js');
const cacheDir = path.join(__dirname, '.kegg_cache');

// 曜日ローテーション定義 (0:日曜 〜 6:土曜、JST基準)
const ROTATION_SCHEDULE = {
  0: {
    dayName: '日曜日',
    companies: ['honzo', 'matsuura', 'taikoseido', 'sakamoto', 'tatebayashi', 'iskra', 'sugihara', 'kyushin', 'yatsume'],
    title: '定期巡回更新（日曜日：本草・松浦・太虎精堂・阪本・建林・イスクラ・杉原・救心・八ッ目）'
  },
  1: {
    dayName: '月曜日',
    companies: ['tsumura'],
    title: '定期巡回更新（月曜日：ツムラ）'
  },
  2: {
    dayName: '火曜日',
    companies: ['kotaro'],
    title: '定期巡回更新（火曜日：小太郎漢方製薬）'
  },
  3: {
    dayName: '水曜日',
    companies: ['kracie'],
    title: '定期巡回更新（水曜日：クラシエ）'
  },
  4: {
    dayName: '木曜日',
    companies: ['uchida'],
    title: '定期巡回更新（木曜日：ウチダ和漢薬）'
  },
  5: {
    dayName: '金曜日',
    companies: ['tochimoto', 'zaiseido'],
    title: '定期巡回更新（金曜日：栃本天海堂・剤盛堂薬品）'
  },
  6: {
    dayName: '土曜日',
    companies: ['sanwa', 'jps', 'osugi'],
    title: '定期巡回更新（土曜日：三和生薬・ジェーピーエス製薬・大杉製薬）'
  }
};

// 医療用「使用上の注意」に収録するセクション順序と表示見出し
const MED_PRECAUTION_SECTIONS = [
  { id: 'par-2', num: '2', label: '禁忌' },
  { id: 'par-7', num: '7', label: '用法及び用量に関連する注意' },
  { id: 'par-8', num: '8', label: '重要な基本的注意' },
  { id: 'par-9', num: '9', label: '特定の背景を有する患者に関する注意' },
  { id: 'par-10', num: '10', label: '相互作用' },
  { id: 'par-11', num: '11', label: '副作用' },
  { id: 'par-14', num: '14', label: '適用上の注意' },
  { id: 'par-15', num: '15', label: 'その他の注意' },
  { id: 'par-20', num: '20', label: '取扱い上の注意' }
];

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

// ============================================================================
// テキスト・数値・表記正規化ユーティリティ
// ============================================================================

function toHalfWidthNum(str) {
  if (!str) return '';
  return str
    .replace(/[０-９]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
    .replace(/．/g, '.')
    .replace(/，/g, ',');
}

function roundAmount(num) {
  return Math.round(num * 10000) / 10000;
}

function parseNumericAmount(numStr, unitStr) {
  const cleaned = toHalfWidthNum(numStr).replace(/,/g, '').trim();
  const val = parseFloat(cleaned);
  if (isNaN(val)) return { amount: null, unit: (unitStr || '').toLowerCase() };
  const unit = (unitStr || 'g').replace(/ｇ/gi, 'g').replace(/ｍｇ/gi, 'mg').replace(/ｍＬ|ｍｌ/gi, 'mL').toLowerCase();
  if (unit === 'mg') {
    const gVal = roundAmount(val / 1000);
    return { amount: gVal, amountStr: `${gVal}g`, unit: 'g' };
  }
  if (unit === 'ml') {
    const mlVal = roundAmount(val);
    return { amount: mlVal, amountStr: `${mlVal}mL`, unit: 'mL' };
  }
  const gVal = roundAmount(val);
  return { amount: gVal, amountStr: `${gVal}g`, unit: 'g' };
}

function cleanText(str) {
  if (!str || typeof str !== 'string') return '';
  return str
    .replace(/\u00A0/g, ' ')
    .replace(/，/g, '、')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .split('\n')
    .map(line => line.replace(/^[\s\u3000]+|[\s\u3000]+$/g, ''))
    .filter(line => line.length > 0)
    .join('\n')
    .trim();
}

/**
 * Cheerio要素から構造（見出し・改行・テーブル行）を保った読みやすいプレーンテキストを生成
 */
function domToCleanText($, $root) {
  if (!$root || $root.length === 0) return '';
  const $clone = $root.clone();
  $clone.find('script, style, noscript').remove();

  // <br> を改行に置換
  $clone.find('br').replaceWith('\n');

  // テーブルの各行を見やすく整形（セル間は「：」またはスペース、行末は改行）
  $clone.find('tr').each((_, tr) => {
    const $tr = $(tr);
    // 入れ子テーブルの親行はスキップし、最内テーブルの行を整形
    if ($tr.find('table').length > 0) return;
    const cells = $tr.children('th, td').map((__, cell) => {
      const $c = $(cell);
      $c.find('br').replaceWith(' ');
      return $c.text().replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim();
    }).get().filter(Boolean);
    if (cells.length > 0) {
      $tr.replaceWith('\n' + cells.join('　') + '\n');
    } else {
      $tr.remove();
    }
  });

  // ブロック要素の前後に改行を挿入してテキスト結合を防ぐ
  $clone.find('h1, h2, h3, h4, h5, h6, p, div, li, dt, dd, section, article').each((_, el) => {
    const $el = $(el);
    $el.prepend('\n');
    $el.append('\n');
  });

  return cleanText($clone.text());
}

/**
 * 剤形をフロントエンド（app.js: DOSAGE_FORMS）の9分類に正規化
 */
function normalizeDosageForm(rawForm, itemName, existingForm) {
  const f = (rawForm || '').replace(/\s+/g, '').trim();
  const n = (itemName || '').trim();

  if (f) {
    if (/顆粒/.test(f)) return '顆粒剤';
    if (/細粒/.test(f)) return '細粒剤';
    if (/カプセル/.test(f)) return 'カプセル剤';
    if (/錠/.test(f)) return '錠剤';
    if (/丸/.test(f)) return '丸剤';
    if (/軟膏|クリーム|ローション|ゲル|パップ|テープ|貼付|外用|坐剤|点眼|点鼻/.test(f)) return '外用剤';
    if (/液|シロップ|エリキシル|ドリンク|内服液/.test(f)) return '液剤・シロップ';
    if (/末/.test(f)) return '末剤';
    if (/刻み|煎|生薬|ティーバッグ/.test(f)) return '煎剤・生薬';
    if (/散/.test(f)) {
      if (/末(M|Ｍ)?$/.test(n) || /末/.test(n)) return '末剤';
      if (existingForm && ['末剤', '細粒剤', '顆粒剤'].includes(existingForm)) return existingForm;
      return '細粒剤';
    }
  }

  // 既存値がある場合は既存値を尊重（未設定時のみ商品名から推定）
  if (existingForm) return existingForm;
  if (/顆粒/.test(n)) return '顆粒剤';
  if (/細粒/.test(n)) return '細粒剤';
  if (/カプセル/.test(n)) return 'カプセル剤';
  if (/錠/.test(n)) return '錠剤';
  if (/丸/.test(n)) return '丸剤';
  if (/軟膏|クリーム|外用/.test(n)) return '外用剤';
  if (/液|シロップ/.test(n)) return '液剤・シロップ';
  if (/末/.test(n)) return '末剤';
  return '煎剤・生薬';
}

/**
 * 括弧の入れ子を考慮して読点・カンマ・改行で分割
 */
function splitOutsideParens(text) {
  const parts = [];
  let cur = '';
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '(' || ch === '（' || ch === '[' || ch === '［') {
      depth++;
      cur += ch;
    } else if (ch === ')' || ch === '）' || ch === ']' || ch === '］') {
      if (depth > 0) depth--;
      cur += ch;
    } else if (depth === 0 && (ch === '、' || ch === ',' || ch === '，' || ch === '\n' || ch === '；' || ch === ';')) {
      if (cur.trim()) parts.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

/**
 * 添加物テキストの正規化と配列化
 */
function parseAdditivesFromText(rawText) {
  if (!rawText) return { found: false, list: [] };
  const cleaned = rawText
    .replace(/\u00A0/g, ' ')
    .replace(/\([D][0-9A-Z]+\)/g, '')
    .replace(/（[D][0-9A-Z]+）/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .trim();

  if (!cleaned) return { found: false, list: [] };
  if (/^(なし|無し|該当なし|含有しない|−|-|—)$/.test(cleaned)) {
    return { found: true, list: [] };
  }

  // 「添加物として、〜を含有する。」の前後定型文を除去
  const stripped = cleaned
    .replace(/^添加物(?:として)?[、，,：:\s]*/, '')
    .replace(/[、，,\s]*を含有(?:する|します)[。.]?$/, '')
    .trim();

  const rawList = splitOutsideParens(stripped);
  const result = [];
  for (const item of rawList) {
    let name = item
      .replace(/^(?:日本薬局方|日局|局外生規|局外規|薬添規|食添)\s*/g, '')
      .replace(/\s+/g, ' ')
      .replace(/[。.]$/, '')
      .trim();
    if (!name || name.length < 2) continue;
    if (/^(なし|無し|該当なし|添加物|含有|その他)$/.test(name)) continue;
    if (!result.includes(name)) result.push(name);
  }
  return { found: true, list: result };
}

/**
 * 既存の添加物配列に残存する旧スクレイパー由来のゴミ（(Dxxxxx)単独要素、1文字分解配列、"なし"等）を正規化
 */
function sanitizeExistingAdditives(arr) {
  if (typeof arr === 'string') {
    return parseAdditivesFromText(arr).list;
  }
  if (!Array.isArray(arr) || arr.length === 0) return [];
  const singleCharCount = arr.filter(x => typeof x === 'string' && x.trim().length <= 1).length;
  if (arr.length >= 4 && singleCharCount / arr.length >= 0.6) {
    return parseAdditivesFromText(arr.join('')).list;
  }
  const result = [];
  for (const raw of arr) {
    if (typeof raw !== 'string') continue;
    const cleaned = raw
      .replace(/\u00A0/g, ' ')
      .replace(/[（(]D[0-9A-Z]+[）)]/g, '')
      .replace(/^(?:日本薬局方|日局|局外生規|局外規|薬添規|食添)\s*/g, '')
      .replace(/\s+/g, ' ')
      .replace(/[。.]$/, '')
      .trim();
    if (!cleaned || cleaned.length < 2) continue;
    if (/^(なし|無し|該当なし|添加物|含有|その他|−|-|—)$/.test(cleaned)) continue;
    if (!result.includes(cleaned)) result.push(cleaned);
  }
  return result;
}

/**
 * 1日服用量（dailyDose）を抽出
 */
function extractDailyDose(usageText, compDoseHint, isMedical) {
  const text = toHalfWidthNum(usageText || '').replace(/，/g, '、');
  const hint = toHalfWidthNum(compDoseHint || '').replace(/，/g, '、');

  if (isMedical) {
    // 例: 通常、成人1日7.5gを2〜3回に分割し...
    const m1 = text.match(/成人\s*1日\s*([0-9.]+(?:[〜～\-][0-9.]+)?\s*(?:g|mg|mL|錠|カプセル|包|丸)(?:[（(][^）)]+[）)])?)/i);
    if (m1) return m1[1].replace(/\s+/g, '');
    const m2 = text.match(/1日\s*([0-9.]+(?:[〜～\-][0-9.]+)?\s*(?:g|mg|mL|錠|カプセル|包|丸)(?:[（(][^）)]+[）)])?)/i);
    if (m2) return m2[1].replace(/\s+/g, '');
    if (hint) return hint;
    if (/漢方処方の調剤に用いる|調剤用/.test(text)) return '調剤用（医師・薬剤師の指示による）';
    return '';
  } else {
    // 一般用: 成分表の「(12錠(4944mg)中)」「(2包(3.75g)中)」が非常に正確
    if (hint) return hint;
    // 用法・用量の成人行から計算または抽出
    const adultLine = text.match(/成人[^\n]*/);
    if (adultLine) {
      const line = adultLine[0].trim();
      const doseM = line.match(/[：:\s]([0-9.\/]+(?:〜[0-9.\/]+)?\s*(?:錠|包|カプセル|丸|g|mL|本|さじ))[^0-9]*([0-9]+回)/i);
      if (doseM) return `成人1回${doseM[1].replace(/\s+/g, '')}（1日${doseM[2]}）`;
      return line.slice(0, 40);
    }
    const mOtc = text.match(/1日\s*[0-9]+\s*回/);
    if (mOtc) return mOtc[0].replace(/\s+/g, '');
    return '';
  }
}

// ============================================================================
// 医療用（japic_med_product & japic_med）完全DOMパーサー
// ============================================================================

/**
 * 医療用「有効成分」欄のテキスト/HTMLから構成生薬・分量・エキス量を精密抽出
 */
function parseMedicalIngredients(rawHtml, item) {
  const ingredients = [];
  let dailyDoseHint = '';
  if (!rawHtml) return { ingredients, dailyDoseHint };

  // HTMLタグを改行・スペースに変換して行配列を作成
  const $tmp = cheerio.load(`<div>${rawHtml}</div>`);
  $tmp('br').replaceWith('\n');
  $tmp('tr').each((_, tr) => {
    const cells = $tmp(tr).children('th,td').map((__, c) => $tmp(c).text().replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim()).get().filter(Boolean);
    if (cells.length) $tmp(tr).replaceWith('\n' + cells.join(' ') + '\n');
  });
  $tmp('p, div, li').each((_, el) => {
    $tmp(el).prepend('\n').append('\n');
  });

  const fullText = toHalfWidthNum($tmp.text())
    .replace(/\u00A0/g, ' ')
    .replace(/\u3000/g, ' ')
    .replace(/，/g, '、');

  // 1日量・基準量ヒントを抽出（例: 本品7.5g中 / 本剤1日量（6.0g）中 / 本品18錠（5.4g）中）
  const doseHintMatch = fullText.match(/(?:本品|本剤)\s*(?:1日量\s*[（(]?\s*)?([0-9.]+\s*(?:g|mg|mL|錠|カプセル|包|丸)(?:\s*[（(][^）)]+[）)])?)\s*[）)]?\s*中/i);
  if (doseHintMatch) {
    dailyDoseHint = doseHintMatch[1].replace(/\s+/g, '');
  }

  // エキス成分の抽出（カンマ付き数値 1,200mg や 水製乾燥エキス、軟エキス、エキス粉末 等に対応）
  const extractRegex = /((?:混合生薬の|上記(?:の)?混合生薬(?:より|から)(?:抽出した|製した))?[^\n、。]*?(?:水製乾燥エキス|乾燥エキス末?|水製エキス|軟エキス|エキス粉末?|漢方エキス|乾燥エキス)[^\n、。0-9]*?)\s*([0-9,]+(?:\.[0-9]+)?)\s*(mg|g|mL)/gi;
  let extM;
  const seenExtractKeys = new Set();
  while ((extM = extractRegex.exec(fullText)) !== null) {
    const rawLabel = extM[1].trim();
    const parsedAmt = parseNumericAmount(extM[2], extM[3]);
    if (parsedAmt.amount === null || parsedAmt.amount <= 0) continue;

    // エキス名を簡潔・明確に整形
    let extName = '乾燥エキス';
    if (/水製乾燥エキス/.test(rawLabel)) extName = '水製乾燥エキス';
    else if (/水製エキス/.test(rawLabel)) extName = '水製エキス';
    else if (/軟エキス/.test(rawLabel)) extName = '軟エキス';
    else if (/エキス粉末/.test(rawLabel)) extName = 'エキス粉末';
    else if (/乾燥エキス/.test(rawLabel)) extName = '乾燥エキス';
    else extName = '乾燥エキス';

    const key = `${extName}_${parsedAmt.amountStr}`;
    if (!seenExtractKeys.has(key)) {
      seenExtractKeys.add(key);
      ingredients.push({
        name: extName,
        amount: parsedAmt.amount,
        amountStr: parsedAmt.amountStr,
        isExtract: true
      });
    }
  }

  // 生薬＋分量の抽出
  // 先頭の「本品7.5g中〜」「上記の混合生薬より抽出した〜」やエキス量記述をマスクして誤抽出を防ぐ
  const maskedForHerbs = fullText
    .replace(/(?:本品|本剤)\s*(?:1日量\s*[（(]?\s*)?[0-9.]+\s*(?:g|mg|mL|錠|カプセル|包|丸)(?:\s*[（(][^）)]+[）)])?\s*[）)]?\s*中(?:[（(][^）)]+[）)])?/gi, '\n')
    .replace(/(?:1日量|1包|1錠|3包|18錠|12錠|9錠|6錠|1g)\s*[（(]?\s*[0-9.]*\s*(?:g|mg|mL)?\s*[）)]?\s*中/gi, '\n')
    .replace(/[^\n、。]*?(?:水製乾燥エキス|乾燥エキス末?|水製エキス|軟エキス|エキス粉末?|漢方エキス)\s*[0-9,]+(?:\.[0-9]+)?\s*(?:mg|g|mL)/gi, '\n')
    .replace(/下記の割合の混合生薬[^\n]*/g, '\n')
    .replace(/上記(?:の)?混合生薬(?:より|から)[^\n]*/g, '\n')
    .replace(/より製した[^\n]*/g, '\n')
    .replace(/より得た[^\n]*/g, '\n')
    .replace(/を含有する[。.]?/g, '\n');

  const lines = maskedForHerbs.split('\n').map(l => l.trim()).filter(Boolean);

  // 生薬1件のパターン（1行に複数連続していても matchAll で全件取得）
  // 例: 日局カッコン 4.0g / 局外生規アキョウ 3.0g / 日局 加工ブシ末 0.5g / よく苡仁 5.0g / カンゾウ末 1.0g
  const herbRegex = /(?:日本薬局方|日局|局外生規|局外規)?\s*((?:よく苡仁|[ァ-ヶー一-龠々ヵヶ]+)(?:[（(][ァ-ヶー一-龠々ぁ-ん]+[）)])?(?:末)?)\s*[:：]?\s*([0-9,]+(?:\.[0-9]+)?)\s*(mg|g|mL)(?![A-Za-z0-9])/gi;

  const INVALID_HERB_RE = /^(エキス|乾燥|水製|粉末|混合|生薬|下記|上記|本品|本剤|割合|成分|分量|日量|有効|含有|中|包|錠|丸|回|約|計|合計|相当|抽出|製剤|添加|保存|規定|規格|単位|日局|局外|日本薬局方|末|軟)$/;
  const seenHerbs = new Map();

  for (const line of lines) {
    // 説明文・注釈行を除外
    if (/^(?:注[0-9]|※|なお|ただし)/.test(line)) continue;
    let m;
    while ((m = herbRegex.exec(line)) !== null) {
      let name = m[1]
        .replace(/^(?:日本薬局方|日局|局外生規|局外規)/, '')
        .replace(/^(?:より|から|および|及び|並びに)/, '')
        .trim();

      if (!name || name.length < 2) continue;
      if (INVALID_HERB_RE.test(name)) continue;
      if (/エキス|乾燥|水製|本品|本剤|下記|上記|割合|含有|混合生薬|日量|処方|調剤|相当|抽出/.test(name)) continue;

      const parsedAmt = parseNumericAmount(m[2], m[3]);
      if (parsedAmt.amount === null || parsedAmt.amount <= 0) continue;

      // 同一生薬が重複した場合は合算ではなく既存優先（同一ページ内重複テーブル対策）
      if (!seenHerbs.has(name)) {
        seenHerbs.set(name, true);
        ingredients.push({
          name,
          amount: parsedAmt.amount,
          amountStr: parsedAmt.amountStr,
          isExtract: false
        });
      }
    }
  }

  // 単味生薬（例: 「局外生規アキョウ」「1g中、アキョウ1g含有」「日局オウゴン」）のフォールバック
  if (ingredients.length === 0) {
    const singleWithAmt = fullText.match(/(?:1g中[、,\s]*)?(?:日本薬局方|日局|局外生規|局外規)?\s*([ァ-ヶー一-龠々]{2,15}(?:末)?)\s*([0-9.]+)\s*(g|mg)\s*含有/i);
    if (singleWithAmt) {
      const name = singleWithAmt[1].replace(/^(?:日本薬局方|日局|局外生規|局外規)/, '').trim();
      const parsedAmt = parseNumericAmount(singleWithAmt[2], singleWithAmt[3]);
      if (name && !INVALID_HERB_RE.test(name)) {
        ingredients.push({
          name,
          amount: parsedAmt.amount,
          amountStr: parsedAmt.amountStr,
          isExtract: false
        });
      }
    } else {
      const singleNoAmt = fullText.match(/(?:日本薬局方|日局|局外生規|局外規)\s*([ァ-ヶー一-龠々]{2,15}(?:末)?)/);
      if (singleNoAmt) {
        const name = singleNoAmt[1].trim();
        if (name && !INVALID_HERB_RE.test(name)) {
          ingredients.push({
            name,
            amount: null,
            amountStr: '調剤用生薬',
            isExtract: false
          });
        }
      }
    }
  }

  return { ingredients, dailyDoseHint };
}

/**
 * japic_med_product ページから対象商品に一致する「有効成分」「添加剤」「剤形」ブロックを抽出
 */
function parseMedicalProductHtml(prodHtml, item) {
  const result = {
    ingredients: [],
    additivesFound: false,
    additives: [],
    dosageFormRaw: '',
    dailyDoseHint: '',
    fallbackEfficacy: '',
    fallbackUsage: ''
  };
  if (!prodHtml) return result;

  const $ = cheerio.load(prodHtml);

  // パターンA: テーブルベース（複数の製品テーブルがある場合は販売名一致度で最適ブロックを選択）
  const candidates = [];
  $('table').each((_, tbl) => {
    const $tbl = $(tbl);
    // 入れ子の外側テーブルはスキップ（直接の組成行を持つテーブルのみ対象）
    const rows = $tbl.children('tbody').length ? $tbl.children('tbody').children('tr') : $tbl.children('tr');
    const block = { salesName: '', activeHtml: '', additiveText: '', dosageForm: '' };
    let hasRelevant = false;

    rows.each((__, tr) => {
      const cells = $(tr).children('th, td');
      if (cells.length < 2) return;
      const key = $(cells[0]).text().replace(/\s+/g, '').trim();
      const $val = $(cells[1]);
      if (/^販売名/.test(key)) {
        block.salesName = $val.text().replace(/\s+/g, ' ').trim();
      } else if (/^有効成分/.test(key)) {
        block.activeHtml = $val.html() || '';
        hasRelevant = true;
      } else if (/^添加[剤物]/.test(key)) {
        block.additiveText = $val.text().replace(/\s+/g, ' ').trim();
        hasRelevant = true;
      } else if (/^剤形/.test(key)) {
        block.dosageForm = $val.text().replace(/\s+/g, ' ').trim();
        hasRelevant = true;
      }
    });

    if (hasRelevant) candidates.push(block);
  });

  // 同一ページ内に「組成テーブル」と「性状（剤形）テーブル」が分かれているケースもあるためマージ対応
  const itemNorm = (item.rawName || item.name || '').replace(/[\s　（()）［\[\]］]/g, '');
  const scoreBlock = (b) => {
    if (!b.salesName) return 0;
    const sNorm = b.salesName.replace(/[\s　（()）［\[\]］]/g, '');
    if (sNorm === itemNorm) return 100;
    if (sNorm.includes(itemNorm) || itemNorm.includes(sNorm)) return 50;
    return 1;
  };

  let bestActive = null;
  let bestAdditive = null;
  let bestForm = null;

  for (const b of candidates) {
    const sc = scoreBlock(b);
    if (b.activeHtml && (!bestActive || sc > bestActive.sc)) bestActive = { sc, val: b.activeHtml };
    if (b.additiveText && (!bestAdditive || sc > bestAdditive.sc)) bestAdditive = { sc, val: b.additiveText };
    if (b.dosageForm && (!bestForm || sc > bestForm.sc)) bestForm = { sc, val: b.dosageForm };
  }

  if (bestActive) {
    const parsedIng = parseMedicalIngredients(bestActive.val, item);
    result.ingredients = parsedIng.ingredients;
    result.dailyDoseHint = parsedIng.dailyDoseHint;
  }
  if (bestAdditive) {
    const parsedAdd = parseAdditivesFromText(bestAdditive.val);
    result.additivesFound = parsedAdd.found;
    result.additives = parsedAdd.list;
  }
  if (bestForm) {
    result.dosageFormRaw = bestForm.val;
  }

  // パターンB: テキスト形式フォールバック（栃本アキョウ等の単味生薬ページ）
  const bodyText = domToCleanText($, $('body'));
  if (result.ingredients.length === 0) {
    const mAct = bodyText.match(/有効成分[：:]\s*([^\n]+)/);
    if (mAct) {
      const parsedIng = parseMedicalIngredients(mAct[1], item);
      result.ingredients = parsedIng.ingredients;
      if (!result.dailyDoseHint) result.dailyDoseHint = parsedIng.dailyDoseHint;
    }
  }
  if (!result.additivesFound) {
    const mAdd = bodyText.match(/添加[剤物][：:]\s*([^\n]+)/);
    if (mAdd) {
      const parsedAdd = parseAdditivesFromText(mAdd[1]);
      result.additivesFound = parsedAdd.found;
      result.additives = parsedAdd.list;
    }
  }
  if (!result.dosageFormRaw) {
    const mForm = bodyText.match(/剤形[：:]\s*([^\n]+)/);
    if (mForm) result.dosageFormRaw = mForm[1].trim();
  }

  // 単味生薬等で japic_med 側に効能・用法が無い場合のフォールバック
  const mEffFb = bodyText.match(/4\.\s*効能(?:又は|または)効果\n([^\n]+(?:\n(?![0-9]+\.)[^\n]+)*)/);
  if (mEffFb) result.fallbackEfficacy = cleanText(mEffFb[1]);
  const mUseFb = bodyText.match(/6\.\s*用法(?:及び|および)用量\n([^\n]+(?:\n(?![0-9]+\.)[^\n]+)*)/);
  if (mUseFb) result.fallbackUsage = cleanText(mUseFb[1]);

  return result;
}

/**
 * japic_med ページから効能効果・用法用量・使用上の注意（全対象セクション）を完全DOM抽出
 */
function parseMedicalMainHtml(medHtml, prodParsed, item) {
  const result = {
    efficacy: '',
    usage: '',
    dailyDose: '',
    precautions: '',
    dosageForm: '',
    ingredients: prodParsed.ingredients || [],
    additivesFound: prodParsed.additivesFound,
    additives: prodParsed.additives || []
  };

  if (medHtml) {
    const $ = cheerio.load(medHtml);

    const getSectionText = (id, numPrefix) => {
      let $h = $(`h4#${id}`);
      if ($h.length === 0 && numPrefix) {
        $h = $('h4.contents-title, h4').filter((_, el) => {
          const t = $(el).text().trim();
          return new RegExp(`^${numPrefix}\\.\\s*`).test(t);
        }).first();
      }
      if ($h.length === 0) return '';

      // 直後の .contents-block 優先、無ければ次の h4 までの兄弟要素を全収集
      const $nextBlock = $h.next('.contents-block');
      if ($nextBlock.length > 0) {
        return domToCleanText($, $nextBlock);
      }
      const parts = [];
      let $cur = $h.next();
      while ($cur.length && !$cur.is('h4') && !$cur.is('h3')) {
        const txt = domToCleanText($, $cur);
        if (txt) parts.push(txt);
        $cur = $cur.next();
      }
      return cleanText(parts.join('\n'));
    };

    // 4. 効能又は効果
    const eff = getSectionText('par-4', '4');
    if (eff) result.efficacy = eff;

    // 6. 用法及び用量
    const use = getSectionText('par-6', '6');
    if (use) result.usage = use;

    // 使用上の注意（全対象セクションを見出し付きで欠落なく収録）
    const precParts = [];
    for (const sec of MED_PRECAUTION_SECTIONS) {
      const txt = getSectionText(sec.id, sec.num);
      if (txt && txt.length >= 2) {
        precParts.push(`【${sec.label}】\n${txt}`);
      }
    }
    if (precParts.length > 0) {
      result.precautions = precParts.join('\n\n');
    }
  }

  // 単味生薬等で本体に無い場合のフォールバック
  if (!result.efficacy && prodParsed.fallbackEfficacy) {
    result.efficacy = prodParsed.fallbackEfficacy;
  }
  if (!result.usage && prodParsed.fallbackUsage) {
    result.usage = prodParsed.fallbackUsage;
  }

  // 1日服用量
  result.dailyDose = extractDailyDose(result.usage, prodParsed.dailyDoseHint, true);

  // 剤形正規化
  result.dosageForm = normalizeDosageForm(prodParsed.dosageFormRaw, item.rawName || item.name, item.dosageForm);

  return result;
}

// ============================================================================
// 一般用医薬品（japic_otc）完全DOMパーサー
// ============================================================================

function parseOtcHtml(html, item) {
  const result = {
    ingredients: [],
    additivesFound: false,
    additives: [],
    dosageForm: '',
    classification: '',
    feature: '',
    efficacy: '',
    usage: '',
    usageNotes: '',
    dailyDose: '',
    precautions: ''
  };
  if (!html) return result;

  const $ = cheerio.load(html);

  let compDoseHint = '';
  let dosageFormRaw = '';

  // 1. 基本情報テーブルの走査（成分・添加物・剤形・リスク区分）
  $('tr').each((_, tr) => {
    const $tr = $(tr);
    // 入れ子テーブルの親行はスキップしたいが、成分行は直下td[1]に内部tableを持つため children('td,th') === 2 で判定
    const cells = $tr.children('th, td');
    if (cells.length !== 2) return;

    const $k = $(cells[0]);
    const $v = $(cells[1]);
    const keyText = $k.text().replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim();

    // 成分テーブル
    if (/^成分(?:\s|\(|（|$)/.test(keyText) && keyText.length < 60 && result.ingredients.length === 0) {
      // 基準量（例: 成分 (12錠(4944mg)中) → 12錠(4944mg)）
      const afterComp = keyText.replace(/^成分\s*/, '').trim();
      const hintM = afterComp.match(/^[（(](.+)[）)]$/);
      if (hintM) {
        compDoseHint = hintM[1].replace(/中$/, '').trim();
      } else if (afterComp) {
        compDoseHint = afterComp.replace(/中$/, '').trim();
      }

      const $innerRows = $v.find('table tr');
      if ($innerRows.length > 0) {
        $innerRows.each((__, itr) => {
          const itds = $(itr).children('td, th');
          if (itds.length < 2) return;

          const $nameTd = $(itds[0]).clone();
          // KEGGエントリID用の span を除去
          $nameTd.find('span').remove();
          let name = $nameTd.text()
            .replace(/\u00A0/g, ' ')
            .replace(/\([D][0-9A-Z]+\)/g, '')
            .replace(/^(?:日本薬局方|日局|局外生規|局外規)\s*/, '')
            .replace(/\s+/g, ' ')
            .trim();

          const amtRaw = $(itds[1]).text().replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim();
          if (!name || !amtRaw) return;

          const amtNorm = toHalfWidthNum(amtRaw);
          // 例: 3467mg / 5.33g / 2.37mL(固形物1g) / 1,200mg
          const mAmt = amtNorm.match(/([0-9,]+(?:\.[0-9]+)?)\s*(mg|g|mL)/i);
          if (!mAmt) return;

          const parsedAmt = parseNumericAmount(mAmt[1], mAmt[2]);
          const isExtract = /エキス|水製|軟エキス/.test(name);

          // 固形物換算がある mL 表記は amountStr に原文を保持
          const amountStr = /固形物|原生薬/.test(amtNorm) ? amtRaw : parsedAmt.amountStr;

          result.ingredients.push({
            name,
            amount: parsedAmt.amount,
            amountStr,
            isExtract
          });
        });
      }
      return;
    }

    // 添加物
    if (/^添加[物剤]$/.test(keyText) && !result.additivesFound) {
      const $divs = $v.children('div');
      if ($divs.length > 0) {
        const list = [];
        $divs.each((__, d) => {
          const $d = $(d).clone();
          $d.find('span').remove();
          const name = $d.text()
            .replace(/\u00A0/g, ' ')
            .replace(/\([D][0-9A-Z]+\)/g, '')
            .replace(/^(?:日本薬局方|日局|局外生規|局外規)\s*/, '')
            .replace(/\s+/g, ' ')
            .trim();
          if (name && name.length >= 2 && !/^(なし|無し|該当なし)$/.test(name) && !list.includes(name)) {
            list.push(name);
          }
        });
        result.additivesFound = true;
        result.additives = list;
      } else {
        const $vClone = $v.clone();
        $vClone.find('span').remove();
        const parsedAdd = parseAdditivesFromText($vClone.text());
        result.additivesFound = parsedAdd.found;
        result.additives = parsedAdd.list;
      }
      return;
    }

    // リスク区分・医薬品区分
    if (/リスク区分|医薬品区分|分類/.test(keyText) && keyText.length < 20 && !result.classification) {
      const cls = $v.text().replace(/\s+/g, ' ').trim();
      if (cls) result.classification = cls;
      return;
    }

    // 剤形
    if (/^剤形$/.test(keyText) && !dosageFormRaw) {
      dosageFormRaw = $v.text().replace(/\s+/g, ' ').trim();
    }
  });

  // 2. 本文 h4 セクションを「次の h4 / h3 まで全兄弟要素収集」で途中切断ゼロ抽出
  const sections = {};
  $('h4').each((_, h) => {
    const title = $(h).text().replace(/\s+/g, '').trim();
    const chunks = [];
    let $cur = $(h).next();
    while ($cur.length && !$cur.is('h4') && !$cur.is('h3')) {
      const txt = domToCleanText($, $cur);
      if (txt) chunks.push(txt);
      $cur = $cur.next();
    }
    const content = cleanText(chunks.join('\n'));
    if (title && content) {
      sections[title] = content;
    }
  });

  const findSection = (re) => {
    for (const [k, v] of Object.entries(sections)) {
      if (re.test(k)) return v;
    }
    return '';
  };

  result.efficacy = findSection(/効果[・･]?効能|効能[・･]?効果/);
  result.feature = findSection(/^特徴$/);
  result.usage = findSection(/^用法[・･]?用量$/);
  result.usageNotes = findSection(/用法に関する注意|用法[・･]?用量に関連する注意/);

  const mainPrec = findSection(/^使用上の注意$/);
  const storagePrec = findSection(/保管及び?取り扱い?に関する注意|保管及び?取扱い上の注意/);
  const otherPrec = findSection(/^その他$/);

  const precParts = [];
  if (mainPrec) precParts.push(mainPrec);
  if (result.usageNotes) precParts.push(`【用法に関する注意】\n${result.usageNotes}`);
  if (storagePrec) precParts.push(`【保管及び取扱い上の注意】\n${storagePrec}`);
  if (otherPrec && otherPrec.length > 10 && !/^問い合わせ|電話/.test(otherPrec)) {
    precParts.push(`【その他】\n${otherPrec}`);
  }
  result.precautions = precParts.join('\n\n');

  result.dailyDose = extractDailyDose(result.usage, compDoseHint, false);
  result.dosageForm = normalizeDosageForm(dosageFormRaw, item.rawName || item.name, item.dosageForm);

  return result;
}

// ============================================================================
// HTTP取得（WAF自動クールダウン・リトライ・キャッシュ対応）
// ============================================================================

function getCachePath(cacheKey) {
  const safe = cacheKey.replace(/[^a-zA-Z0-9_-]/g, '_');
  return path.join(cacheDir, `${safe}.html`);
}

async function fetchKeggPage(url, cacheKey, options) {
  const fullUrl = url.startsWith('http') ? url : `https://www.kegg.jp/medicus-bin/${url}`;

  if (options.useCache && cacheKey) {
    const cp = getCachePath(cacheKey);
    if (fs.existsSync(cp)) {
      const cached = fs.readFileSync(cp, 'utf8');
      if (cached && cached.length > 200) {
        return { html: cached, fromCache: true };
      }
    }
  }

  let attempts = 0;
  const maxAttempts = 3;
  while (attempts < maxAttempts) {
    attempts++;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15000);
      const res = await fetch(fullUrl, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'ja,en-US;q=0.9,en;q=0.8'
        },
        signal: controller.signal
      });
      clearTimeout(timer);

      if (res.ok) {
        const html = await res.text();
        if (options.saveCache && cacheKey && html && html.length > 200) {
          if (!fs.existsSync(cacheDir)) fs.mkdirSync(cacheDir, { recursive: true });
          fs.writeFileSync(getCachePath(cacheKey), html, 'utf8');
        }
        return { html, fromCache: false };
      }

      if (res.status === 403 || res.status === 429 || res.status === 503) {
        console.warn(`[WAF/RATE ${res.status}] ${fullUrl} (attempt ${attempts}/${maxAttempts}) -> cooling down 65s...`);
        await delay(65000);
        continue;
      }

      if (res.status === 404) {
        return { html: '', fromCache: false, status: 404 };
      }

      console.warn(`[HTTP ${res.status}] ${fullUrl} (attempt ${attempts}/${maxAttempts})`);
      await delay(2000 * attempts);
    } catch (err) {
      console.warn(`[FETCH ERR] ${fullUrl} (attempt ${attempts}/${maxAttempts}): ${err.message}`);
      await delay(2500 * attempts);
    }
  }

  throw new Error(`Failed after ${maxAttempts} attempts: ${fullUrl}`);
}

// ============================================================================
// 差分判定・データベース反映・保存
// ============================================================================

function normalizeIngredientsForCompare(ings) {
  if (!Array.isArray(ings)) return '';
  return JSON.stringify(ings.map(i => ({
    n: (i.name || '').trim(),
    a: i.amount ?? null,
    s: (i.amountStr || '').trim(),
    e: Boolean(i.isExtract)
  })));
}

function rebuildSearchIndexes(p) {
  const herbNames = Array.isArray(p.ingredients)
    ? p.ingredients.filter(i => !i.isExtract && i.name).map(i => i.name.trim())
    : [];
  const allIngNames = Array.isArray(p.ingredients)
    ? p.ingredients.map(i => i.name).filter(Boolean)
    : [];
  const addText = Array.isArray(p.additives) ? p.additives.join(' ') : '';

  p.searchHerbs = herbNames.join(' ');
  p.searchAll = [
    p.name,
    p.rawName && p.rawName !== p.name ? p.rawName : '',
    p.searchReadings || '',
    p.companyName,
    p.subCategory,
    p.dosageForm,
    p.efficacy,
    p.usage,
    allIngNames.join(' '),
    addText
  ].filter(Boolean).join(' ');
}

function saveDatabase(db) {
  const jsonStr = JSON.stringify(db, null, 2);
  fs.writeFileSync(dataJsonPath, jsonStr, 'utf8');
  const jsContent =
    'const kampoData = ' + jsonStr + ';\n\n' +
    'if (typeof window !== "undefined") {\n' +
    '  window.__KAMPO_DATA__ = kampoData;\n' +
    '}\n' +
    'if (typeof module !== "undefined" && module.exports) {\n' +
    '  module.exports = kampoData;\n' +
    '}\n';
  fs.writeFileSync(jsDataPath, jsContent, 'utf8');
}

function getJstNow() {
  const now = new Date();
  return new Date(now.getTime() + 9 * 60 * 60 * 1000);
}

function getJapicCode(url) {
  if (!url) return null;
  const m = url.match(/japic_code=([A-Za-z0-9]+)/);
  return m ? m[1] : null;
}

function parseCliArgs() {
  const args = process.argv.slice(2);
  const opts = {
    all: args.includes('--all'),
    dryRun: args.includes('--dry-run'),
    useCache: args.includes('--use-cache'),
    saveCache: args.includes('--use-cache') || args.includes('--all') || args.includes('--save-cache'),
    day: null,
    companies: null,
    codes: null,
    limit: null,
    delayMs: 500
  };

  for (const a of args) {
    if (a.startsWith('--day=')) opts.day = parseInt(a.split('=')[1], 10);
    else if (a.startsWith('--company=')) opts.companies = a.split('=')[1].split(',').map(s => s.trim()).filter(Boolean);
    else if (a.startsWith('--code=')) opts.codes = a.split('=')[1].split(',').map(s => s.trim()).filter(Boolean);
    else if (a.startsWith('--limit=')) opts.limit = parseInt(a.split('=')[1], 10);
    else if (a.startsWith('--delay=')) opts.delayMs = parseInt(a.split('=')[1], 10);
  }
  return opts;
}

async function main() {
  const opts = parseCliArgs();
  console.log('=== STARTING KEGG DATA UPDATE (Cheerio DOM Parser v3) ===');

  if (!fs.existsSync(dataJsonPath)) {
    console.error('Error: data.json not found at', dataJsonPath);
    process.exit(1);
  }

  const db = JSON.parse(fs.readFileSync(dataJsonPath, 'utf8'));
  const allItems = db.data || [];

  const jstNow = getJstNow();
  const targetDay = (opts.day !== null && !isNaN(opts.day)) ? opts.day : jstNow.getUTCDay();
  const schedule = ROTATION_SCHEDULE[targetDay] || ROTATION_SCHEDULE[0];

  let targetItems = allItems;
  let runTitle = schedule.title;

  if (opts.codes && opts.codes.length > 0) {
    const codeSet = new Set(opts.codes);
    targetItems = allItems.filter(p => codeSet.has(getJapicCode(p.url)));
    runTitle = `個別コード検証・更新（${opts.codes.join(', ')}）`;
  } else if (opts.companies && opts.companies.length > 0) {
    const compSet = new Set(opts.companies);
    targetItems = allItems.filter(p => compSet.has(p.company));
    runTitle = `指定メーカー巡回更新（${opts.companies.join(', ')}）`;
  } else if (opts.all) {
    targetItems = allItems;
    runTitle = '全社一括KEGG完全同期・修復更新';
  } else {
    targetItems = allItems.filter(p => schedule.companies.includes(p.company));
  }

  if (opts.limit && opts.limit > 0) {
    targetItems = targetItems.slice(0, opts.limit);
  }

  console.log(`Mode: ${opts.all ? 'ALL' : opts.codes ? 'CODES' : opts.companies ? 'COMPANIES' : `DAY=${targetDay} (${schedule.dayName})`}`);
  console.log(`Target items: ${targetItems.length} / Total DB: ${allItems.length} | dryRun=${opts.dryRun} | useCache=${opts.useCache} | delay=${opts.delayMs}ms`);

  const updatedItems = [];
  let processed = 0;
  let fetchedFromNet = 0;
  let skippedNonKegg = 0;
  let errorCount = 0;
  const fieldChangeCounts = {};

  for (const p of targetItems) {
    processed++;
    const url = p.url || '';
    const isMedUrl = url.includes('japic_med');
    const isOtcUrl = url.includes('japic_otc');

    if (!isMedUrl && !isOtcUrl) {
      // 非KEGG品目でも既存添加物の破損データ（文字列・1文字分解等）のみ安全に正規化
      if (p.additives && (!Array.isArray(p.additives) || p.additives.length > 0)) {
        const sanitized = sanitizeExistingAdditives(p.additives);
        if (!Array.isArray(p.additives) || JSON.stringify(sanitized) !== JSON.stringify(p.additives)) {
          p.additives = sanitized;
          rebuildSearchIndexes(p);
          fieldChangeCounts['添加物'] = (fieldChangeCounts['添加物'] || 0) + 1;
          updatedItems.push({ name: p.name, company: p.company, companyName: p.companyName, fields: ['添加物'] });
        }
      }
      skippedNonKegg++;
      continue;
    }

    const code = getJapicCode(url);
    if (!code) {
      skippedNonKegg++;
      continue;
    }

    try {
      let parsed = null;
      let didNetworkFetch = false;

      if (isMedUrl) {
        const medRes = await fetchKeggPage(url, `med_${code}`, opts);
        if (!medRes.fromCache) {
          didNetworkFetch = true;
          fetchedFromNet++;
          await delay(opts.delayMs);
        }

        const prodUrl = `japic_med_product?id=${code}`;
        const prodRes = await fetchKeggPage(prodUrl, `med_prod_${code}`, opts);
        if (!prodRes.fromCache) {
          didNetworkFetch = true;
          fetchedFromNet++;
          await delay(opts.delayMs);
        }

        const prodParsed = parseMedicalProductHtml(prodRes.html, p);
        parsed = parseMedicalMainHtml(medRes.html, prodParsed, p);
      } else {
        const otcRes = await fetchKeggPage(url, `otc_${code}`, opts);
        if (!otcRes.fromCache) {
          didNetworkFetch = true;
          fetchedFromNet++;
          await delay(opts.delayMs);
        }
        parsed = parseOtcHtml(otcRes.html, p);
      }

      const modifiedFields = [];

      // 1. 構成生薬・分量・エキス量（抽出できた場合のみ安全更新）
      if (parsed.ingredients && parsed.ingredients.length > 0) {
        const oldIngKey = normalizeIngredientsForCompare(p.ingredients);
        const newIngKey = normalizeIngredientsForCompare(parsed.ingredients);
        if (oldIngKey !== newIngKey) {
          p.ingredients = parsed.ingredients;
          if (Array.isArray(p.components)) {
            p.components = parsed.ingredients;
          }
          modifiedFields.push('構成生薬・分量');
        }
      }

      // 2. 添加物（明示的に取得できた場合は最新で上書き、KEGG側に記載がない場合は既存配列のゴミを正規化）
      if (parsed.additivesFound) {
        const oldAdds = JSON.stringify(p.additives || []);
        const newAdds = JSON.stringify(parsed.additives || []);
        if (oldAdds !== newAdds) {
          p.additives = parsed.additives;
          modifiedFields.push('添加物');
        }
      } else if (p.additives && (!Array.isArray(p.additives) || p.additives.length > 0)) {
        const sanitized = sanitizeExistingAdditives(p.additives);
        if (!Array.isArray(p.additives) || JSON.stringify(sanitized) !== JSON.stringify(p.additives)) {
          p.additives = sanitized;
          modifiedFields.push('添加物');
        }
      }

      // 3. 効能又は効果
      if (parsed.efficacy && parsed.efficacy.length >= 3 && parsed.efficacy !== (p.efficacy || '')) {
        p.efficacy = parsed.efficacy;
        modifiedFields.push('効能効果');
      }

      // 4. 用法及び用量
      if (parsed.usage && parsed.usage.length >= 3 && parsed.usage !== (p.usage || '')) {
        p.usage = parsed.usage;
        modifiedFields.push('用法及び用量');
      }

      // 5. 1日服用量
      if (parsed.dailyDose && parsed.dailyDose !== (p.dailyDose || '')) {
        p.dailyDose = parsed.dailyDose;
        modifiedFields.push('1日服用量');
      }

      // 6. 使用上の注意
      if (parsed.precautions && parsed.precautions.length >= 10 && parsed.precautions !== (p.precautions || '')) {
        p.precautions = parsed.precautions;
        modifiedFields.push('使用上の注意');
      }

      // 7. 剤形
      if (parsed.dosageForm && parsed.dosageForm !== (p.dosageForm || '')) {
        p.dosageForm = parsed.dosageForm;
        modifiedFields.push('剤形');
      }

      // 8. OTC固有（特徴・用法に関する注意・リスク区分）
      if (!isMedUrl) {
        if (parsed.feature && parsed.feature.length >= 5 && parsed.feature !== (p.feature || '')) {
          p.feature = parsed.feature;
          modifiedFields.push('特徴');
        }
        if (parsed.usageNotes && parsed.usageNotes !== (p.usageNotes || '')) {
          p.usageNotes = parsed.usageNotes;
          modifiedFields.push('用法に関する注意');
        }
        if (parsed.classification && parsed.classification !== (p.classification || '')) {
          p.classification = parsed.classification;
          modifiedFields.push('医薬品区分');
        }
      }

      if (modifiedFields.length > 0) {
        rebuildSearchIndexes(p);
        for (const f of modifiedFields) {
          fieldChangeCounts[f] = (fieldChangeCounts[f] || 0) + 1;
        }
        updatedItems.push({
          name: p.name,
          company: p.company,
          companyName: p.companyName,
          fields: modifiedFields
        });
        if (opts.dryRun || updatedItems.length <= 30 || processed % 50 === 0) {
          console.log(`[UPDATED] ${p.name} (${p.companyName}): ${modifiedFields.join(', ')}`);
        }
      }

      if (opts.dryRun) {
        console.log(`--- DRY RUN DETAIL: ${p.name} [${p.type}] (${code}) ---`);
        console.log(`  dosageForm: ${p.dosageForm} | dailyDose: ${p.dailyDose}`);
        console.log(`  ingredients (${(p.ingredients || []).length}): ${(p.ingredients || []).map(i => `${i.name}:${i.amountStr}${i.isExtract ? '[EX]' : ''}`).join(', ')}`);
        console.log(`  additives (${(p.additives || []).length}): ${(p.additives || []).join('、')}`);
        console.log(`  efficacy (${(p.efficacy || '').length}c): ${(p.efficacy || '').replace(/\n/g, ' ').slice(0, 100)}`);
        console.log(`  usage (${(p.usage || '').length}c): ${(p.usage || '').replace(/\n/g, ' ').slice(0, 100)}`);
        console.log(`  precautions (${(p.precautions || '').length}c): ${(p.precautions || '').replace(/\n/g, ' ').slice(0, 140)}`);
      }

      if (processed % 50 === 0 || processed === targetItems.length) {
        console.log(`Progress: ${processed}/${targetItems.length} inspected | updated=${updatedItems.length} | netFetches=${fetchedFromNet} | errors=${errorCount}`);
      }

      // 長時間実行時の中間チェックポイント保存（200件ごと）
      if (!opts.dryRun && opts.all && processed % 200 === 0 && updatedItems.length > 0) {
        saveDatabase(db);
        console.log(`[CHECKPOINT] Saved intermediate progress at ${processed}/${targetItems.length}`);
      }
    } catch (err) {
      errorCount++;
      console.warn(`[Skip] Failed to fetch/parse ${p.name} (${p.url}): ${err.message}`);
    }
  }

  console.log('\n=== SUMMARY ===');
  console.log(`Inspected: ${processed} (non-KEGG skipped: ${skippedNonKegg}, errors: ${errorCount}, netRequests: ${fetchedFromNet})`);
  console.log(`Updated items: ${updatedItems.length}`);
  console.log('Changed fields breakdown:', JSON.stringify(fieldChangeCounts, null, 2));

  if (opts.dryRun) {
    console.log('=== DRY RUN FINISHED (NO FILES WRITTEN) ===');
    return;
  }

  // 更新履歴（updateHistory）の記録（JST基準）
  const dateStr = `${jstNow.getUTCFullYear()}-${String(jstNow.getUTCMonth() + 1).padStart(2, '0')}-${String(jstNow.getUTCDate()).padStart(2, '0')}`;

  if (!db.updateHistory) db.updateHistory = [];
  if (!db.changes) db.changes = { added: [], deleted: [], lastUpdated: '' };
  db.changes.lastUpdated = new Date().toISOString();

  if (updatedItems.length > 0) {
    const summaryStr = `改訂・情報更新: ${updatedItems.length}件`;
    const historyEntry = {
      date: dateStr,
      type: opts.all ? 'full_kegg_sync' : 'daily_auto_update',
      title: runTitle,
      summary: summaryStr,
      details: [
        {
          category: `改訂・更新商品（${updatedItems.length}件）`,
          items: updatedItems.slice(0, 100).map(u => `${u.name}（変更項目: ${u.fields.join('、')}）`).concat(
            updatedItems.length > 100 ? [`...他 ${updatedItems.length - 100}件`] : []
          )
        }
      ]
    };
    // 同一日・同一タイプの直近エントリがある場合は重複追加せず最新に更新
    if (db.updateHistory.length > 0 && db.updateHistory[0].date === dateStr && db.updateHistory[0].type === historyEntry.type) {
      db.updateHistory[0] = historyEntry;
    } else {
      db.updateHistory.unshift(historyEntry);
    }
    if (db.updateHistory.length > 30) {
      db.updateHistory = db.updateHistory.slice(0, 30);
    }
    console.log(`[HISTORY ADDED] ${historyEntry.title} - ${summaryStr}`);
  } else {
    console.log(`[NO CHANGES] All ${targetItems.length} items are up to date.`);
  }

  saveDatabase(db);
  console.log('=== KEGG DATA UPDATE COMPLETED SUCCESSFULLY ===');
}

main().catch(err => {
  console.error('Fatal error in KEGG update:', err);
  process.exit(1);
});
