/*
 * Team logos for the timing tower: 9x9 LED marks, drawn for the panel, one
 * per F1 team, picked by the team name the timing feed gives each driver.
 * A team that isn't here (or a MotoGP rider) gets its colour bar instead.
 *
 * '.' is an LED left off; each letter is a colour from LOGO_INK.
 * No nullish or optional chaining here either: see panel.js.
 */

const LOGO_INK = {
  S: 0xc8d0d8, K: 0x1a1a1a, Y: 0xffd400, R: 0xff2a1f, G: 0x00a651, W: 0xf2f2f2,
  O: 0xff8000, B: 0x1e5bc6, P: 0xff4fa3, L: 0x00b2a9, N: 0x0a2a6b, A: 0xd4a017,
};

const LOGOS = {
  // a three-pointed star in a ring
  mercedes: ['..SSSSS..', '.S..S..S.', 'S...S...S', 'S...S...S', 'S..SSS..S', 'S.S...S.S', 'SS.....SS', '.S.....S.', '..SSSSS..'],
  // a yellow shield, a black horse, the tricolour across the top
  ferrari: ['GGGWWWRRR', 'YYYYYYYYY', 'YYYYKKYYY', 'YYYKKKYYY', 'YYKKKYYYY', 'YYYKYKYYY', '.YYKYKYY.', '..YYYYY..', '...YYY...'],
  // a papaya swoosh
  mclaren: ['.........', '.........', '.......O.', '.....OOO.', '...OOOOO.', '.OOOOOO..', 'OOOOO....', 'OO.......', '.........'],
  // two red bulls under a yellow sun
  redbull: ['.........', '...YYY...', '..YYYYY..', 'RR.YYY.RR', 'RRRR.RRRR', '.RRR.RRR.', '.R.R.R.R.', '.........', 'NNNNNNNNN'],
  // wings
  aston: ['.........', '.........', 'LLL.W.LLL', '.LLLWLLL.', '..LLWLL..', '...LWL...', '....L....', '.........', '.........'],
  // the A
  alpine: ['....B....', '...BBB...', '...B.B...', '..BB.BB..', '..B...B..', '.BBBBBBB.', '.B.....B.', 'BB.....BB', 'P.......P'],
  // the W
  williams: ['.........', 'B.......B', 'B.......B', 'B...B...B', '.B..B..B.', '.B.B.B.B.', '..BB.BB..', '..B...B..', '.........'],
  // a bull's head
  racingbulls: ['W.......W', 'WW.....WW', '.WBBBBBW.', '..BBBBB..', '..BWBWB..', '..BBBBB..', '...BBB...', '...BRB...', '....B....'],
  // the H
  haas: ['.........', 'WW....WW.', 'WW....WW.', 'WWRRRRWW.', 'WW....WW.', 'WW....WW.', '.........', 'RRRRRRRR.', '.........'],
  // four rings
  audi: ['.........', '.........', '.S.S.S.S.', 'S.S.S.S.S', 'S.S.S.S.S', '.S.S.S.S.', '.........', '.RRRRRRR.', '.........'],
  // a quartered crest
  cadillac: ['SSSSSSSSS', 'SKKASRRBS', 'SKKASRRBS', 'SAAASBBBS', 'SSSSSSSSS', 'SRRBSKKAS', '.SRBSKAS.', '..SSSSS..', '....S....'],
};

// the feed's team name -> a logo; sponsors come and go, so match on a word
function teamLogo(name) {
  const n = String(name || '').toLowerCase();
  if (!n) return null;
  if (n.indexOf('racing bulls') >= 0 || n.indexOf('rb f1') >= 0 || n === 'rb') return LOGOS.racingbulls;
  if (n.indexOf('red bull') >= 0) return LOGOS.redbull;
  const keys = ['mercedes', 'ferrari', 'mclaren', 'aston', 'alpine', 'williams', 'haas', 'audi', 'sauber', 'cadillac'];
  for (let i = 0; i < keys.length; i++) {
    if (n.indexOf(keys[i]) >= 0) return LOGOS[keys[i] === 'sauber' ? 'audi' : keys[i]];
  }
  return null;
}

// draws the logo with its top left at (x, y); false when the team has none
function drawTeamLogo(name, x, y) {
  const art = teamLogo(name);
  if (!art) return false;
  art.forEach((row, j) => {
    for (let i = 0; i < row.length; i++) if (row[i] !== '.') setPx(x + i, y + j, LOGO_INK[row[i]]);
  });
  return true;
}
