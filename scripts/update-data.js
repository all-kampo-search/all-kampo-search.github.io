/**
 * 全漢方製薬会社 KEGG公式添付文書 巡回・同期スクリプト（Cheerio完全DOMパーサー版 v4）
 * - 曜日ごとの7日間ローテーション定期巡回（JST基準）＋ 全件一括修復（--all）＋ カタログ高速同期（--catalog-only）
 * - 新商品の自動検知（メーカー別KEGG検索）→ 詳細ページ全項目取得 → 読み・ソートキー生成 → DB追加＆更新履歴明記
 * - 登録削除商品の安全検知（KEGG公式未登録メッセージ＋リトライ再確認＋安全ブレーカー）→ DB削除＆更新履歴明記
 * - 医療用医薬品：japic_med（効能・用法・使用上の注意全セクション）＋ japic_med_product（構成生薬・分量・エキス量・添加剤・剤形）
 * - 一般用医薬品（OTC）：japic_otc の成分テーブル・添加物・効能・用法・使用上の注意（兄弟DOM全収集）
 * - WAF（403/429/503）検知時の自動クールダウン＆リトライ、中断再開キャッシュ対応
 * - data.json と js/data.js（kampoData / window.__KAMPO_DATA__ 両対応）を完全同期保存
 *
 * 使い方:
 *   node update-data.js                        # 本日（JST）の曜日ローテーション（新商品追加＋改訂更新＋登録削除）
 *   node update-data.js --day=1                # 指定曜日（0:日〜6:土）を実行
 *   node update-data.js --all                  # 全18社の新商品追加＋全品目再巡回＋登録削除
 *   node update-data.js --catalog-only         # 全18社の新商品追加＋削除候補ピンポイント確認・削除（高速）
 *   node update-data.js --company=yatsume,tsumura --dry-run
 *   node update-data.js --code=K2004000002 --dry-run
 */

const fs = require('fs');
const path = require('path');
const cheerio = require('cheerio');
const { q0, L0, U0, Q0, xA } = require('./fetch_helpers.js');

const dataJsonPath = path.join(__dirname, '../data.json');
const jsDataPath = path.join(__dirname, '../js/data.js');
const cacheDir = path.join(__dirname, '.kegg_cache');

// 全18社のメタ情報・KEGG検索クエリ・厳密な自社判定パターン
const COMPANY_META = {
  tsumura: { id: 'tsumura', name: 'ツムラ', query: 'ツムラ', ownerMatch: /ツムラ/, brandColor: '#C8102E' },
  kracie: { id: 'kracie', name: 'クラシエ', query: 'クラシエ', ownerMatch: /クラシエ/, brandColor: '#0066B2' },
  kotaro: { id: 'kotaro', name: '小太郎漢方製薬', query: '小太郎漢方製薬', ownerMatch: /小太郎/, brandColor: '#1b6840' },
  osugi: { id: 'osugi', name: '大杉製薬', query: '大杉製薬', ownerMatch: /大杉|オースギ/, brandColor: '#E65100' },
  sanwa: { id: 'sanwa', name: '三和生薬', query: '三和生薬', ownerMatch: /三和生薬/, brandColor: '#4A148C' },
  honzo: { id: 'honzo', name: '本草製薬', query: '本草製薬', ownerMatch: /本草製薬/, brandColor: '#00695C' },
  matsuura: { id: 'matsuura', name: '松浦薬業', query: '松浦薬業', ownerMatch: /松浦/, brandColor: '#8D6E63' },
  taikoseido: { id: 'taikoseido', name: '太虎精堂製薬', query: '太虎精堂製薬', ownerMatch: /太虎精堂|太虎堂/, brandColor: '#880E4F' },
  tatebayashi: { id: 'tatebayashi', name: '建林松鶴堂', query: '建林松鶴堂', ownerMatch: /建林松鶴堂/, brandColor: '#2E7D32' },
  uchida: { id: 'uchida', name: 'ウチダ和漢薬', query: 'ウチダ和漢薬', ownerMatch: /ウチダ/, brandColor: '#1A237E' },
  jps: { id: 'jps', name: 'ジェーピーエス製薬', query: 'ジェーピーエス製薬', ownerMatch: /ジェーピーエス|JPS/i, brandColor: '#00838F' },
  zaiseido: { id: 'zaiseido', name: '剤盛堂薬品(ホノミ)', query: '剤盛堂薬品', ownerMatch: /剤盛堂/, brandColor: '#B45309' },
  kyushin: { id: 'kyushin', name: '救心製薬', query: '救心製薬', ownerMatch: /救心製薬/, brandColor: '#BE123C' },
  tochimoto: { id: 'tochimoto', name: '栃本天海堂', query: '栃本天海堂', ownerMatch: /栃本天海堂/, brandColor: '#3F6212' },
  yatsume: { id: 'yatsume', name: '八ッ目製薬', query: '八ッ目製薬', ownerMatch: /八ッ目|八ツ目/, brandColor: '#7C2D12' },
  sakamoto: { id: 'sakamoto', name: '阪本漢法製薬', query: '阪本漢法製薬', ownerMatch: /阪本漢法/, brandColor: '#1D4ED8' },
  sugihara: { id: 'sugihara', name: '杉原達二商店', query: '杉原達二商店', ownerMatch: /杉原達二/, brandColor: '#475569' },
  iskra: { id: 'iskra', name: 'イスクラ産業', query: 'イスクラ産業', ownerMatch: /イスクラ/, brandColor: '#0F766E' }
};

// ツムラ標準処方番号対応表
const TSUMURA_NUMBERS = {
  '葛根湯': 1, '葛根湯加川芎辛夷': 2, '乙字湯': 3, '安中散': 5, '十味敗毒湯': 6,
  '八味地黄丸': 7, '大柴胡湯': 8, '小柴胡湯': 9, '柴胡桂枝湯': 10, '柴胡桂枝乾姜湯': 11,
  '柴胡加竜骨牡蛎湯': 12, '半夏瀉心湯': 14, '黄連解毒湯': 15, '半夏厚朴湯': 16, '五苓散': 17,
  '桂枝加朮附湯': 18, '小青竜湯': 19, '防已黄耆湯': 20, '小半夏加茯苓湯': 21, '消風散': 22,
  '当帰芍薬散': 23, '加味逍遙散': 24, '桂枝茯苓丸': 25, '桂枝加竜骨牡蛎湯': 26, '麻黄湯': 27,
  '越婢加朮湯': 28, '麦門冬湯': 29, '真武湯': 30, '呉茱萸湯': 31, '人参湯': 32,
  '大黄牡丹皮湯': 33, '白虎加人参湯': 34, '四逆散': 35, '木防已湯': 36, '半夏白朮天麻湯': 37,
  '当帰四逆加呉茱萸生姜湯': 38, '苓桂朮甘湯': 39, '猪苓湯': 40, '補中益気湯': 41, '六君子湯': 43,
  '十全大補湯': 48, '潤腸湯': 51, '抑肝散': 54, '清上防風湯': 58, '防風通聖散': 62,
  '五積散': 63, '炙甘草湯': 64, '芍薬甘草湯': 68, '抑肝散加陳皮半夏': 83, '神秘湯': 85,
  '治打撲一方': 89, '清肺湯': 90, '竹茹温胆湯': 91, '滋陰至宝湯': 92, '滋陰降火湯': 93,
  '小建中湯': 99, '大建中湯': 100, '辛夷清肺湯': 104, '牛車腎気丸': 107, '柴苓湯': 114,
  '胃苓湯': 115, '排膿散及湯': 122, '麻子仁丸': 126, '茵蔯蒿湯': 135
};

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

function domToCleanText($, $root) {
  if (!$root || $root.length === 0) return '';
  const $clone = $root.clone();
  $clone.find('script, style, noscript').remove();
  $clone.find('br').replaceWith('\n');

  $clone.find('tr').each((_, tr) => {
    const $tr = $(tr);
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

  $clone.find('h1, h2, h3, h4, h5, h6, p, div, li, dt, dd, section, article').each((_, el) => {
    const $el = $(el);
    $el.prepend('\n');
    $el.append('\n');
  });

  return cleanText($clone.text());
}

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

  if (existingForm) return existingForm;
  if (/顆粒/.test(n)) return '顆粒剤';
  if (/細粒/.test(n)) return '細粒剤';
  if (/カプセル/.test(n)) return 'カプセル剤';
  if (/錠|トローチ/.test(n)) return '錠剤';
  if (/丸/.test(n)) return '丸剤';
  if (/軟膏|クリーム|外用|パップ|膏/.test(n)) return '外用剤';
  if (/液|シロップ|ドリンク/.test(n)) return '液剤・シロップ';
  if (/末/.test(n)) return '末剤';
  return '煎剤・生薬';
}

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

function extractDailyDose(usageText, compDoseHint, isMedical) {
  const text = toHalfWidthNum(usageText || '').replace(/，/g, '、');
  const hint = toHalfWidthNum(compDoseHint || '').replace(/，/g, '、');

  if (isMedical) {
    const m1 = text.match(/成人\s*1日\s*([0-9.]+(?:[〜～\-][0-9.]+)?\s*(?:g|mg|mL|錠|カプセル|包|丸)(?:[（(][^）)]+[）)])?)/i);
    if (m1) return m1[1].replace(/\s+/g, '');
    const m2 = text.match(/1日\s*([0-9.]+(?:[〜～\-][0-9.]+)?\s*(?:g|mg|mL|錠|カプセル|包|丸)(?:[（(][^）)]+[）)])?)/i);
    if (m2) return m2[1].replace(/\s+/g, '');
    if (hint) return hint;
    if (/漢方処方の調剤に用いる|調剤用/.test(text)) return '調剤用（医師・薬剤師の指示による）';
    return '';
  } else {
    if (hint) return hint;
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

/**
 * KEGG公式の「登録削除（未登録）」ページ判定
 * 403/429/空エラーでは絶対にtrueを返さず、KEGGの公式未登録文言がある場合のみtrue
 */
function isKeggDeletedPage(html) {
  if (!html || typeof html !== 'string') return false;
  return /該当する(?:医療用|一般用)医薬品情報は登録されていません/.test(html);
}

// ============================================================================
// 医療用（japic_med_product & japic_med）完全DOMパーサー
// ============================================================================

function parseMedicalIngredients(rawHtml, item) {
  const ingredients = [];
  let dailyDoseHint = '';
  if (!rawHtml) return { ingredients, dailyDoseHint };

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

  const doseHintMatch = fullText.match(/(?:本品|本剤)\s*(?:1日量\s*[（(]?\s*)?([0-9.]+\s*(?:g|mg|mL|錠|カプセル|包|丸)(?:\s*[（(][^）)]+[）)])?)\s*[）)]?\s*中/i);
  if (doseHintMatch) {
    dailyDoseHint = doseHintMatch[1].replace(/\s+/g, '');
  }

  const extractRegex = /((?:混合生薬の|上記(?:の)?混合生薬(?:より|から)(?:抽出した|製した))?[^\n、。]*?(?:水製乾燥エキス|乾燥エキス末?|水製エキス|軟エキス|エキス粉末?|漢方エキス|乾燥エキス)[^\n、。0-9]*?)\s*([0-9,]+(?:\.[0-9]+)?)\s*(mg|g|mL)/gi;
  let extM;
  const seenExtractKeys = new Set();
  while ((extM = extractRegex.exec(fullText)) !== null) {
    const rawLabel = extM[1].trim();
    const parsedAmt = parseNumericAmount(extM[2], extM[3]);
    if (parsedAmt.amount === null || parsedAmt.amount <= 0) continue;

    let extName = '乾燥エキス';
    if (/水製乾燥エキス/.test(rawLabel)) extName = '水製乾燥エキス';
    else if (/水製エキス/.test(rawLabel)) extName = '水製エキス';
    else if (/軟エキス/.test(rawLabel)) extName = '軟エキス';
    else if (/エキス粉末/.test(rawLabel)) extName = 'エキス粉末';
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
  const herbRegex = /(?:日本薬局方|日局|局外生規|局外規)?\s*((?:よく苡仁|[ァ-ヶー一-龠々ヵヶ]+)(?:[（(][ァ-ヶー一-龠々ぁ-ん]+[）)])?(?:末)?)\s*[:：]?\s*([0-9,]+(?:\.[0-9]+)?)\s*(mg|g|mL)(?![A-Za-z0-9])/gi;
  const INVALID_HERB_RE = /^(エキス|乾燥|水製|粉末|混合|生薬|下記|上記|本品|本剤|割合|成分|分量|日量|有効|含有|中|包|錠|丸|回|約|計|合計|相当|抽出|製剤|添加|保存|規定|規格|単位|日局|局外|日本薬局方|末|軟)$/;
  const seenHerbs = new Map();

  for (const line of lines) {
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

  if (ingredients.length === 0) {
    const singleWithAmt = fullText.match(/(?:1g中[、,\s]*)?(?:日本薬局方|日局|局外生規|局外規)?\s*((?:よく苡仁|[ァ-ヶー一-龠々]{2,15})(?:末)?)\s*([0-9.]+)\s*(g|mg)\s*含有/i);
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
      const singleNoAmt = fullText.match(/(?:日本薬局方|日局|局外生規|局外規)\s*((?:よく苡仁|[ァ-ヶー一-龠々]{2,15})(?:末)?)/);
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
  const candidates = [];
  $('table').each((_, tbl) => {
    const $tbl = $(tbl);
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

  const mEffFb = bodyText.match(/4\.\s*効能(?:又は|または)効果\n([^\n]+(?:\n(?![0-9]+\.)[^\n]+)*)/);
  if (mEffFb) result.fallbackEfficacy = cleanText(mEffFb[1]);
  const mUseFb = bodyText.match(/6\.\s*用法(?:及び|および)用量\n([^\n]+(?:\n(?![0-9]+\.)[^\n]+)*)/);
  if (mUseFb) result.fallbackUsage = cleanText(mUseFb[1]);

  return result;
}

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

    const eff = getSectionText('par-4', '4');
    if (eff) result.efficacy = eff;

    const use = getSectionText('par-6', '6');
    if (use) result.usage = use;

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

  if (!result.efficacy && prodParsed.fallbackEfficacy) {
    result.efficacy = prodParsed.fallbackEfficacy;
  }
  if (!result.usage && prodParsed.fallbackUsage) {
    result.usage = prodParsed.fallbackUsage;
  }

  result.dailyDose = extractDailyDose(result.usage, prodParsed.dailyDoseHint, true);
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
    subCategoryFromPage: '',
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

  $('tr').each((_, tr) => {
    const $tr = $(tr);
    const cells = $tr.children('th, td');
    if (cells.length !== 2) return;

    const $k = $(cells[0]);
    const $v = $(cells[1]);
    const keyText = $k.text().replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim();

    if (/^成分(?:\s|\(|（|$)/.test(keyText) && keyText.length < 60 && result.ingredients.length === 0) {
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
          const mAmt = amtNorm.match(/([0-9,]+(?:\.[0-9]+)?)\s*(mg|g|mL)/i);
          if (!mAmt) return;

          const parsedAmt = parseNumericAmount(mAmt[1], mAmt[2]);
          const isExtract = /エキス|水製|軟エキス/.test(name);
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

    if (/^医薬品分類$|^リスク区分$|^医薬品区分$/.test(keyText) && !result.classification) {
      const cls = $v.text().replace(/\s+/g, ' ').trim();
      if (cls) result.classification = cls;
      return;
    }

    if (/^小分類$/.test(keyText) && !result.subCategoryFromPage) {
      const sub = $v.text().replace(/\s+/g, ' ').trim();
      if (sub) result.subCategoryFromPage = L0(sub);
      return;
    }

    if (/^剤形$/.test(keyText) && !dosageFormRaw) {
      dosageFormRaw = $v.text().replace(/\s+/g, ' ').trim();
    }
  });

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

async function fetchKeggPage(url, cacheKey, options, forceNoCache = false) {
  const fullUrl = url.startsWith('http') ? url : `https://www.kegg.jp/medicus-bin/${url}`;

  if (!forceNoCache && options.useCache && cacheKey) {
    const cp = getCachePath(cacheKey);
    if (fs.existsSync(cp)) {
      const cached = fs.readFileSync(cp, 'utf8');
      if (cached && cached.length > 200) {
        return { html: cached, fromCache: true, status: 200 };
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
        if (options.saveCache && cacheKey && html && html.length > 200 && !isKeggDeletedPage(html)) {
          if (!fs.existsSync(cacheDir)) fs.mkdirSync(cacheDir, { recursive: true });
          fs.writeFileSync(getCachePath(cacheKey), html, 'utf8');
        }
        return { html, fromCache: false, status: res.status };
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

/**
 * 登録削除の2重確認（キャッシュを使わず必ず生アクセスして確定）
 */
async function confirmKeggDeleted(url, opts) {
  await delay(Math.max(opts.delayMs, 600));
  try {
    const recheck = await fetchKeggPage(url, null, opts, true);
    return recheck.status === 200 && isKeggDeletedPage(recheck.html);
  } catch (e) {
    return false;
  }
}

// ============================================================================
// メーカー別 KEGG 検索による新商品自動検知・カタログ取得
// ============================================================================

const KAMPO_NAME_OR_SUB_RE = /漢方|生薬|湯|散|丸|飲|煎|膏|平胃|三黄|二陳|四君子|六君子|十全|柴苓|五苓|補中|加味|葛根|柴胡|桂枝|当帰|芍薬|半夏|黄連|黄芩|麻黄|防風|防已|防己|六味|八味|牛車|人参|真武|麦門冬|小青竜|大建中|小建中|抑肝|清上|清肺|潤腸|麻子仁|茵蔯|茵陳|排膿|治打撲|神秘|炙甘草|辛夷|竹茹|滋陰|苓桂|猪苓|呉茱萸|白虎|四逆|木防|大黄|越婢|消風|乙字|安中|十味|藿香|川芎|芎帰|薏苡仁|よく苡仁/;

/**
 * 指定メーカーのKEGG公式カタログ（医療用＋一般用）を検索し、
 * 1) 現在KEGGに存在する全コード集合
 * 2) 既存DBに無い「漢方・生薬系新商品候補」リスト
 * を返す
 */
async function fetchCompanyKeggCatalog(companyId, existingKeys, existingNameKeys, opts) {
  const meta = COMPANY_META[companyId];
  if (!meta) return { liveKeys: new Set(), newCandidates: [] };

  const liveKeys = new Set();
  const newCandidates = [];
  const seenNewKeys = new Set();
  const seenNewNameKeys = new Set();

  // 1. 医療用（display=med）
  for (let page = 1; page <= 30; page++) {
    const searchUrl = `search_drug?display=med&search_keyword=${encodeURIComponent(meta.query)}&page=${page}`;
    let res;
    try {
      res = await fetchKeggPage(searchUrl, null, opts, true);
      await delay(opts.delayMs);
    } catch (e) {
      console.warn(`[Catalog MED skip] ${meta.name} p${page}: ${e.message}`);
      break;
    }
    const $ = cheerio.load(res.html || '');
    const rows = $('table.list1 tr');
    let rowCount = 0;

    rows.each((_, tr) => {
      const tds = $(tr).find('td');
      if (tds.length < 3) return;
      const $a = $(tds[0]).find('a').first();
      if (!$a.length) return;
      rowCount++;

      const href = ($a.attr('href') || '').replace(/^\//, '');
      const code = getJapicCode(href);
      if (!code || !href.includes('japic_med')) return;

      const fullCol0 = $(tds[0]).text().replace(/\s+/g, ' ').trim();
      const rawName = $a.text().replace(/\s+/g, ' ').trim();
      const subRaw = $(tds[1]).text().replace(/\s+/g, ' ').trim();
      const effType = $(tds[2]).text().replace(/\s+/g, ' ').trim();

      // 厳密な自社判定（商品名セル末尾の会社名表記で判定）
      if (!meta.ownerMatch.test(fullCol0)) return;

      const key = `med_${code}`;
      liveKeys.add(key);

      const nameKey = getItemNameKey(meta.id, 'medical', rawName);
      if (existingKeys.has(key) || seenNewKeys.has(key) || existingNameKeys.has(nameKey) || seenNewNameKeys.has(nameKey)) return;

      // 医療用漢方・生薬フィルタ
      const isKampo = effType.includes('漢方') || effType.includes('生薬') || KAMPO_NAME_OR_SUB_RE.test(subRaw);
      if (!isKampo) return;

      seenNewKeys.add(key);
      seenNewNameKeys.add(nameKey);
      newCandidates.push({
        type: 'medical',
        code,
        url: href,
        rawName,
        subRaw,
        effType,
        company: meta.id,
        companyName: meta.name,
        brandColor: meta.brandColor
      });
    });

    const hasNext = $('a').toArray().some(a => $(a).text().trim() === '次へ');
    if (rowCount === 0 || !hasNext) break;
  }

  // 2. 一般用（display=otc）
  for (let page = 1; page <= 30; page++) {
    const searchUrl = `search_drug?display=otc&search_keyword=${encodeURIComponent(meta.query)}&page=${page}`;
    let res;
    try {
      res = await fetchKeggPage(searchUrl, null, opts, true);
      await delay(opts.delayMs);
    } catch (e) {
      console.warn(`[Catalog OTC skip] ${meta.name} p${page}: ${e.message}`);
      break;
    }
    const $ = cheerio.load(res.html || '');
    const rows = $('table.list1 tr');
    let rowCount = 0;

    rows.each((_, tr) => {
      const tds = $(tr).find('td');
      if (tds.length < 3) return;
      const $a = $(tds[0]).find('a').first();
      if (!$a.length) return;
      rowCount++;

      const href = ($a.attr('href') || '').replace(/^\//, '');
      const code = getJapicCode(href);
      if (!code || !href.includes('japic_otc')) return;

      const rawName = $a.text().replace(/\s+/g, ' ').trim();
      const makerCol = $(tds[1]).text().replace(/\s+/g, ' ').trim();
      const subRaw = $(tds[2]).text().replace(/\s+/g, ' ').trim();

      // 厳密な自社判定（会社名カラムで判定）
      if (!meta.ownerMatch.test(makerCol)) return;

      const key = `otc_${code}`;
      liveKeys.add(key);

      const nameKey = getItemNameKey(meta.id, 'otc', rawName);
      if (existingKeys.has(key) || seenNewKeys.has(key) || existingNameKeys.has(nameKey) || seenNewNameKeys.has(nameKey)) return;

      // OTC漢方・生薬フィルタ（西洋薬や入浴剤・非漢方製品を除外）
      const isNonKampoName = /バス|入浴|うがい|歯磨|洗眼|目薬|点眼|リップ|ハンドクリーム|シャンプー|コンディショナー|ドリンク剤|ビタミン|整腸|乳酸菌|便秘薬(?!.*漢方)|解熱鎮痛|鼻炎スプレー|点鼻/.test(rawName);
      if (isNonKampoName) return;

      const isKampo = KAMPO_NAME_OR_SUB_RE.test(subRaw) || KAMPO_NAME_OR_SUB_RE.test(rawName);
      if (!isKampo) return;

      seenNewKeys.add(key);
      seenNewNameKeys.add(nameKey);
      newCandidates.push({
        type: 'otc',
        code,
        url: href,
        rawName,
        subRaw,
        company: meta.id,
        companyName: meta.name,
        brandColor: meta.brandColor
      });
    });

    const hasNext = $('a').toArray().some(a => $(a).text().trim() === '次へ');
    if (rowCount === 0 || !hasNext) break;
  }

  return { liveKeys, newCandidates };
}

/**
 * 新商品候補の詳細ページを取得し、DBスキーマ準拠の完全オブジェクトを生成
 */
async function buildNewItemRecord(cand, opts) {
  const isMed = cand.type === 'medical';
  const subCategory = L0(cand.subRaw || '');
  const name = U0(cand.rawName || '');
  const sortKey = Q0(name);
  const subCategorySortKey = Q0(subCategory);

  let formulaNo = null;
  if (isMed) {
    const noMatch = cand.rawName.match(/(\d+)/);
    if (cand.company === 'tsumura') {
      if (TSUMURA_NUMBERS[subCategory]) formulaNo = String(TSUMURA_NUMBERS[subCategory]);
      else if (noMatch) formulaNo = String(parseInt(noMatch[1], 10));
    } else if (noMatch) {
      formulaNo = String(parseInt(noMatch[1], 10));
    }
  }

  const baseItem = {
    name,
    rawName: cand.rawName,
    url: cand.url,
    type: cand.type,
    company: cand.company,
    companyName: cand.companyName,
    brandColor: cand.brandColor,
    formulaNo,
    otcCategory: isMed ? null : 'otc',
    subCategory: subCategory || (isMed ? '漢方製剤' : '一般用漢方製剤'),
    sortKey,
    subCategorySortKey,
    efficacy: '',
    usage: '',
    dailyDose: '',
    precautions: '',
    dosageForm: '',
    ingredients: [],
    components: [],
    additives: [],
    searchReadings: `${sortKey} ${subCategorySortKey}`.trim(),
    searchName: xA(name)
  };

  if (isMed) {
    const medRes = await fetchKeggPage(cand.url, `med_${cand.code}`, opts);
    if (!medRes.fromCache) await delay(opts.delayMs);
    if (isKeggDeletedPage(medRes.html)) return null;

    const prodRes = await fetchKeggPage(`japic_med_product?id=${cand.code}`, `med_prod_${cand.code}`, opts);
    if (!prodRes.fromCache) await delay(opts.delayMs);

    const prodParsed = parseMedicalProductHtml(prodRes.html, baseItem);
    const parsed = parseMedicalMainHtml(medRes.html, prodParsed, baseItem);

    baseItem.ingredients = parsed.ingredients;
    baseItem.components = parsed.ingredients;
    baseItem.additives = parsed.additives;
    baseItem.efficacy = parsed.efficacy;
    baseItem.usage = parsed.usage;
    baseItem.dailyDose = parsed.dailyDose;
    baseItem.precautions = parsed.precautions;
    baseItem.dosageForm = parsed.dosageForm;
  } else {
    const otcRes = await fetchKeggPage(cand.url, `otc_${cand.code}`, opts);
    if (!otcRes.fromCache) await delay(opts.delayMs);
    if (isKeggDeletedPage(otcRes.html)) return null;

    const parsed = parseOtcHtml(otcRes.html, baseItem);

    // 二段フィルタ（OTC）：成分が取れており、明らかに漢方/生薬エキス・生薬を含むか確認
    const hasHerbOrExtract = parsed.ingredients.some(i =>
      i.isExtract || /カッコン|マオウ|カンゾウ|ケイヒ|シャクヤク|ショウキョウ|タイソウ|ブクリョウ|ソウジュツ|ビャクジュツ|トウキ|センキュウ|ジオウ|サイコ|ハンゲ|オウゴン|オウレン|オウバク|サンシシ|ニンジン|キキョウ|セッコウ|ダイオウ|ボウショウ|ボタンピ|トウニン|タクシャ|チョレイ|チンピ|コウボク|キジツ|ボウフウ|ケイガイ|レンギョウ|ハッカ|ブシ|ゴシュユ|サンシュユ|サンヤク|オウギ|ヨクイニン|バクモンドウ|ゴミシ|アキョウ|ボレイ|リュウコツ|ウイキョウ|シュクシャ|エンゴサク|センソ|ゴオウ|ロクジョウ|ユウタン|ジャコウ|生薬|末/.test(i.name)
    );
    if (parsed.ingredients.length === 0 || !hasHerbOrExtract) {
      return null;
    }

    if (parsed.subCategoryFromPage) {
      baseItem.subCategory = parsed.subCategoryFromPage;
      baseItem.subCategorySortKey = Q0(parsed.subCategoryFromPage);
      baseItem.searchReadings = `${baseItem.sortKey} ${baseItem.subCategorySortKey}`.trim();
    }
    baseItem.ingredients = parsed.ingredients;
    baseItem.components = parsed.ingredients;
    baseItem.additives = parsed.additives;
    baseItem.efficacy = parsed.efficacy;
    baseItem.feature = parsed.feature;
    baseItem.usage = parsed.usage;
    baseItem.usageNotes = parsed.usageNotes;
    baseItem.dailyDose = parsed.dailyDose;
    baseItem.precautions = parsed.precautions;
    baseItem.dosageForm = parsed.dosageForm;
    if (parsed.classification) baseItem.classification = parsed.classification;
  }

  rebuildSearchIndexes(baseItem);
  return baseItem;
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

function reindexGlobalItems(items) {
  items.forEach((it, idx) => {
    it._globalIndex = idx;
  });
}

function saveDatabase(db) {
  reindexGlobalItems(db.data);
  if (typeof db.totalCount === 'number') {
    db.totalCount = db.data.length;
  }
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

function getItemKeggKey(item) {
  const url = item.url || '';
  const code = getJapicCode(url);
  if (!code) return null;
  if (url.includes('japic_med')) return `med_${code}`;
  if (url.includes('japic_otc')) return `otc_${code}`;
  return null;
}

/**
 * 同一会社・同一区分での「同名別包装（別JAPICコード）」や括弧表記ゆれの重複追加を防ぐ正規化キー
 */
function getItemNameKey(company, type, rawName) {
  const base = q0(U0(rawName || ''))
    .replace(/[Ａ-Ｚａ-ｚ０-９]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
    .replace(/[\s\u3000「」『』（）()［］\[\]〔〕【】・･\-−―]/g, '')
    .toLowerCase();
  return `${company}|${type}|${base}`;
}

function parseCliArgs() {
  const args = process.argv.slice(2);
  const opts = {
    all: args.includes('--all'),
    catalogOnly: args.includes('--catalog-only'),
    noDiscovery: args.includes('--no-discovery'),
    dryRun: args.includes('--dry-run'),
    useCache: args.includes('--use-cache'),
    saveCache: args.includes('--use-cache') || args.includes('--all') || args.includes('--save-cache'),
    day: null,
    companies: null,
    codes: null,
    limit: null,
    delayMs: 450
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
  console.log('=== STARTING KEGG DATA UPDATE (Cheerio DOM Parser v4: Sync + Add + Delete) ===');

  if (!fs.existsSync(dataJsonPath)) {
    console.error('Error: data.json not found at', dataJsonPath);
    process.exit(1);
  }

  const db = JSON.parse(fs.readFileSync(dataJsonPath, 'utf8'));
  const allItems = db.data || [];

  const jstNow = getJstNow();
  const targetDay = (opts.day !== null && !isNaN(opts.day)) ? opts.day : jstNow.getUTCDay();
  const schedule = ROTATION_SCHEDULE[targetDay] || ROTATION_SCHEDULE[0];

  let targetCompanies = [];
  let targetItems = allItems;
  let runTitle = schedule.title;

  if (opts.codes && opts.codes.length > 0) {
    const codeSet = new Set(opts.codes);
    targetItems = allItems.filter(p => codeSet.has(getJapicCode(p.url)));
    targetCompanies = [];
    runTitle = `個別コード検証・更新（${opts.codes.join(', ')}）`;
  } else if (opts.companies && opts.companies.length > 0) {
    targetCompanies = opts.companies.filter(c => COMPANY_META[c]);
    const compSet = new Set(targetCompanies);
    targetItems = allItems.filter(p => compSet.has(p.company));
    runTitle = `指定メーカー巡回更新（${targetCompanies.map(c => COMPANY_META[c].name).join('・')}）`;
  } else if (opts.all || opts.catalogOnly) {
    targetCompanies = Object.keys(COMPANY_META);
    targetItems = allItems;
    runTitle = opts.catalogOnly
      ? '全社KEGGカタログ同期（新規追加・登録削除チェック）'
      : '全社一括KEGG完全同期・修復更新';
  } else {
    targetCompanies = schedule.companies;
    targetItems = allItems.filter(p => schedule.companies.includes(p.company));
  }

  if (opts.limit && opts.limit > 0) {
    targetItems = targetItems.slice(0, opts.limit);
  }

  console.log(`Mode: ${opts.catalogOnly ? 'CATALOG-ONLY' : opts.all ? 'ALL' : opts.codes ? 'CODES' : opts.companies ? 'COMPANIES' : `DAY=${targetDay} (${schedule.dayName})`}`);
  console.log(`Target companies: ${targetCompanies.length} | Existing target items: ${targetItems.length} / Total DB: ${allItems.length} | dryRun=${opts.dryRun} | delay=${opts.delayMs}ms`);

  const existingKeys = new Set(allItems.map(getItemKeggKey).filter(Boolean));
  const existingNameKeys = new Set(allItems.map(p => getItemNameKey(p.company, p.type, p.rawName || p.name)));
  const addedItems = [];
  const deletedItems = [];
  const updatedItems = [];
  const fieldChangeCounts = {};
  let skippedNonKegg = 0;
  let errorCount = 0;
  let fetchedFromNet = 0;

  // --------------------------------------------------------------------------
  // STEP 1: 新商品自動検知（＆ --catalog-only 時は削除候補の絞り込み）
  // --------------------------------------------------------------------------
  const liveCatalogKeys = new Set();

  if (!opts.noDiscovery && targetCompanies.length > 0) {
    console.log('\n--- [STEP 1] Discovering new products from KEGG catalog ---');
    for (const compId of targetCompanies) {
      const meta = COMPANY_META[compId];
      const { liveKeys, newCandidates } = await fetchCompanyKeggCatalog(compId, existingKeys, existingNameKeys, opts);
      for (const k of liveKeys) liveCatalogKeys.add(k);

      console.log(`  [${meta.name}] KEGG catalog live=${liveKeys.size}, newCandidates=${newCandidates.length}`);

      for (const cand of newCandidates) {
        try {
          const newRecord = await buildNewItemRecord(cand, opts);
          if (!newRecord) continue;

          const newKey = `${cand.type === 'medical' ? 'med' : 'otc'}_${cand.code}`;
          existingKeys.add(newKey);
          existingNameKeys.add(getItemNameKey(newRecord.company, newRecord.type, newRecord.rawName || newRecord.name));
          addedItems.push({
            record: newRecord,
            name: newRecord.name,
            rawName: newRecord.rawName,
            company: newRecord.company,
            companyName: newRecord.companyName,
            type: newRecord.type,
            url: newRecord.url
          });
          console.log(`  [ADDED] ${newRecord.name} (${newRecord.companyName} / ${newRecord.type === 'medical' ? '医療用' : '一般用'}) [${cand.code}]`);
        } catch (err) {
          errorCount++;
          console.warn(`  [Skip New] Failed to build ${cand.rawName} (${cand.url}): ${err.message}`);
        }
      }
    }
  }

  // --------------------------------------------------------------------------
  // STEP 2: 既存品目の巡回（改訂更新＆登録削除検知）
  // --------------------------------------------------------------------------
  // --catalog-only の場合は、KEGG検索一覧に見つからなかった既存品目だけをピンポイント確認して削除判定
  const itemsToInspect = opts.catalogOnly
    ? targetItems.filter(p => {
        const k = getItemKeggKey(p);
        return k && !liveCatalogKeys.has(k);
      })
    : targetItems;

  console.log(`\n--- [STEP 2] Inspecting ${itemsToInspect.length} existing items (${opts.catalogOnly ? 'deletion candidates only' : 'full update + deletion check'}) ---`);

  const deletedSet = new Set();
  let processed = 0;

  for (const p of itemsToInspect) {
    processed++;
    const url = p.url || '';
    const isMedUrl = url.includes('japic_med');
    const isOtcUrl = url.includes('japic_otc');

    if (!isMedUrl && !isOtcUrl) {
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
      const mainRes = await fetchKeggPage(url, `${isMedUrl ? 'med' : 'otc'}_${code}`, opts, opts.catalogOnly);
      if (!mainRes.fromCache) {
        fetchedFromNet++;
        await delay(opts.delayMs);
      }

      // 登録削除チェック（KEGG公式の未登録メッセージ検知時はキャッシュ無視でリトライ再確認）
      if (mainRes.status === 200 && isKeggDeletedPage(mainRes.html)) {
        const confirmed = await confirmKeggDeleted(url, opts);
        if (confirmed) {
          deletedSet.add(p);
          deletedItems.push({
            name: p.name,
            rawName: p.rawName,
            company: p.company,
            companyName: p.companyName,
            type: p.type,
            code,
            url: p.url
          });
          console.log(`[DELETED] ${p.name} (${p.companyName} / ${p.type === 'medical' ? '医療用' : '一般用'}) [${code}]`);
          continue;
        }
      }

      // --catalog-only 時は削除確認が目的なので、存続確認できたらここで終了
      if (opts.catalogOnly) {
        if (processed % 30 === 0 || processed === itemsToInspect.length) {
          console.log(`Progress (delete check): ${processed}/${itemsToInspect.length} | deleted=${deletedItems.length}`);
        }
        continue;
      }

      let parsed = null;
      if (isMedUrl) {
        const prodRes = await fetchKeggPage(`japic_med_product?id=${code}`, `med_prod_${code}`, opts);
        if (!prodRes.fromCache) {
          fetchedFromNet++;
          await delay(opts.delayMs);
        }
        const prodParsed = parseMedicalProductHtml(prodRes.html, p);
        parsed = parseMedicalMainHtml(mainRes.html, prodParsed, p);
      } else {
        parsed = parseOtcHtml(mainRes.html, p);
      }

      const modifiedFields = [];

      if (parsed.ingredients && parsed.ingredients.length > 0) {
        const oldIngKey = normalizeIngredientsForCompare(p.ingredients);
        const newIngKey = normalizeIngredientsForCompare(parsed.ingredients);
        if (oldIngKey !== newIngKey) {
          p.ingredients = parsed.ingredients;
          if (Array.isArray(p.components)) p.components = parsed.ingredients;
          modifiedFields.push('構成生薬・分量');
        }
      }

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

      if (parsed.efficacy && parsed.efficacy.length >= 3 && parsed.efficacy !== (p.efficacy || '')) {
        p.efficacy = parsed.efficacy;
        modifiedFields.push('効能効果');
      }

      if (parsed.usage && parsed.usage.length >= 3 && parsed.usage !== (p.usage || '')) {
        p.usage = parsed.usage;
        modifiedFields.push('用法及び用量');
      }

      if (parsed.dailyDose && parsed.dailyDose !== (p.dailyDose || '')) {
        p.dailyDose = parsed.dailyDose;
        modifiedFields.push('1日服用量');
      }

      if (parsed.precautions && parsed.precautions.length >= 10 && parsed.precautions !== (p.precautions || '')) {
        p.precautions = parsed.precautions;
        modifiedFields.push('使用上の注意');
      }

      if (parsed.dosageForm && parsed.dosageForm !== (p.dosageForm || '')) {
        p.dosageForm = parsed.dosageForm;
        modifiedFields.push('剤形');
      }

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

      if (processed % 50 === 0 || processed === itemsToInspect.length) {
        console.log(`Progress: ${processed}/${itemsToInspect.length} inspected | updated=${updatedItems.length} | deleted=${deletedItems.length} | errors=${errorCount}`);
      }

      if (!opts.dryRun && opts.all && processed % 200 === 0 && updatedItems.length > 0) {
        saveDatabase(db);
        console.log(`[CHECKPOINT] Saved intermediate progress at ${processed}/${itemsToInspect.length}`);
      }
    } catch (err) {
      errorCount++;
      console.warn(`[Skip] Failed to fetch/parse ${p.name} (${p.url}): ${err.message}`);
    }
  }

  // 安全ブレーカー：対象品目が10件以上で30%超が削除判定になった場合は誤削除防止のため削除を中止
  let applyDeletions = deletedItems.length > 0;
  if (applyDeletions && targetItems.length >= 10 && deletedItems.length / targetItems.length > 0.3) {
    console.error(`[SAFETY BREAKER] Too many deletions detected (${deletedItems.length}/${targetItems.length}). Aborting deletion step to prevent accidental data loss!`);
    applyDeletions = false;
    deletedSet.clear();
    deletedItems.length = 0;
  }

  console.log('\n=== SUMMARY ===');
  console.log(`Added: ${addedItems.length} | Deleted: ${deletedItems.length} | Updated: ${updatedItems.length} | Errors: ${errorCount}`);
  if (addedItems.length > 0) {
    console.log('Added list:', addedItems.map(a => `${a.name} (${a.companyName}/${a.type})`));
  }
  if (deletedItems.length > 0) {
    console.log('Deleted list:', deletedItems.map(d => `${d.name} (${d.companyName}/${d.type})`));
  }
  if (Object.keys(fieldChangeCounts).length > 0) {
    console.log('Changed fields breakdown:', JSON.stringify(fieldChangeCounts, null, 2));
  }

  if (opts.dryRun) {
    console.log('=== DRY RUN FINISHED (NO FILES WRITTEN) ===');
    return;
  }

  // DB配列への削除・追加の反映
  if (applyDeletions && deletedSet.size > 0) {
    db.data = db.data.filter(item => !deletedSet.has(item));
  }
  if (addedItems.length > 0) {
    for (const a of addedItems) {
      db.data.push(a.record);
    }
  }

  // 更新履歴（updateHistory）および db.changes の記録（JST基準）
  const dateStr = `${jstNow.getUTCFullYear()}-${String(jstNow.getUTCMonth() + 1).padStart(2, '0')}-${String(jstNow.getUTCDate()).padStart(2, '0')}`;

  if (!db.updateHistory) db.updateHistory = [];
  if (!db.changes) db.changes = { added: [], deleted: [], lastUpdated: '' };

  db.changes = {
    added: addedItems.map(a => ({ name: a.name, company: a.company, companyName: a.companyName, type: a.type, url: a.url })),
    deleted: deletedItems.map(d => ({ name: d.name, company: d.company, companyName: d.companyName, type: d.type, url: d.url })),
    lastUpdated: new Date().toISOString()
  };

  if (addedItems.length > 0 || deletedItems.length > 0 || updatedItems.length > 0) {
    const summaryParts = [];
    if (addedItems.length > 0) summaryParts.push(`新規追加: ${addedItems.length}件`);
    if (deletedItems.length > 0) summaryParts.push(`登録削除: ${deletedItems.length}件`);
    if (updatedItems.length > 0) summaryParts.push(`改訂・情報更新: ${updatedItems.length}件`);
    const summaryStr = summaryParts.join('、');

    const details = [];
    if (addedItems.length > 0) {
      details.push({
        category: `新規追加商品（${addedItems.length}件）`,
        items: addedItems.map(a => `${a.name}（${a.companyName}・${a.type === 'medical' ? '医療用' : '一般用'}）`)
      });
    }
    if (deletedItems.length > 0) {
      details.push({
        category: `登録削除商品（${deletedItems.length}件）`,
        items: deletedItems.map(d => `${d.name}（${d.companyName}・${d.type === 'medical' ? '医療用' : '一般用'}）— KEGG登録削除により除外`)
      });
    }
    if (updatedItems.length > 0) {
      details.push({
        category: `改訂・更新商品（${updatedItems.length}件）`,
        items: updatedItems.slice(0, 100).map(u => `${u.name}（変更項目: ${u.fields.join('、')}）`).concat(
          updatedItems.length > 100 ? [`...他 ${updatedItems.length - 100}件`] : []
        )
      });
    }

    const historyEntry = {
      date: dateStr,
      type: opts.catalogOnly ? 'catalog_sync' : opts.all ? 'full_kegg_sync' : 'daily_auto_update',
      title: runTitle,
      summary: summaryStr,
      added: addedItems.map(a => ({ name: a.name, companyName: a.companyName })),
      deleted: deletedItems.map(d => ({ name: d.name, companyName: d.companyName })),
      details
    };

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
    console.log(`[NO CHANGES] All items are up to date.`);
  }

  saveDatabase(db);
  console.log(`=== KEGG DATA UPDATE COMPLETED SUCCESSFULLY (Total DB items: ${db.data.length}) ===`);
}

main().catch(err => {
  console.error('Fatal error in KEGG update:', err);
  process.exit(1);
});
