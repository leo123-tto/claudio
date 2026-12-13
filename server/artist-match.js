// 歌手名「差不多」也算同一人：听众记错一个字（陈发儿 / 陈一发儿），音源把歌手登记成别名（陈发发儿）。
// 只放宽含中文的名字，而且要同姓（第一个字相同）：
// - 多一个或少一个字：短的按顺序都在长的里，短的至少 3 个字；
// - 4 个字以上、只差一个字。
// 3 个字只差一个字的不算（周杰伦 / 周华伦是两个人），2 个字的名字不放宽。
const HAN = /[一-鿿]/;

function isSubsequence(short, long) {
  let i = 0;
  for (const ch of long) if (ch === short[i]) i += 1;
  return i === short.length;
}

export function nameClose(a = '', b = '') {
  const x = [...String(a).normalize('NFKC').toLowerCase().replace(/\s+/g, '')];
  const y = [...String(b).normalize('NFKC').toLowerCase().replace(/\s+/g, '')];
  if (!x.length || !y.length) return false;
  if (x.join('') === y.join('')) return true;
  if (!HAN.test(x.join('')) || !HAN.test(y.join('')) || x[0] !== y[0]) return false;
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  if (long.length - short.length === 1) return short.length >= 3 && isSubsequence(short, long);
  if (long.length === short.length && short.length >= 4) {
    let diff = 0;
    for (let i = 0; i < short.length; i += 1) if (short[i] !== long[i]) diff += 1;
    return diff === 1;
  }
  return false;
}

// 一位歌手名对不对得上：互相包含（简称 / 全称），或者上面的「差不多」
export function sameArtist(got = '', want = '') {
  const g = String(got).normalize('NFKC').toLowerCase().trim();
  const w = String(want).normalize('NFKC').toLowerCase().trim();
  if (g.length < 2 || !w) return false;
  return g.includes(w) || w.includes(g) || nameClose(g, w);
}
