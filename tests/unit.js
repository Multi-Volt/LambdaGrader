/*
 * Unit tests for the pure modules: answer key parsing, scoring, CSV, layout codes, saved-data
 * validation and locked backups. Runs inside the app page (see tests/run_unit.py) and
 * resolves to a list of failure messages. An empty list means every test passed.
 */
(async () => {
  const G = window.Grading, L = window.Layout, S = window.Store, B = window.Backup;
  const fails = [];
  let count = 0;
  const eq = (name, got, want) => {
    count++;
    const a = JSON.stringify(got), b = JSON.stringify(want);
    if (a !== b) fails.push(`${name}: got ${a}, want ${b}`);
  };
  const ok = (name, cond) => { count++; if (!cond) fails.push(name); };
  const throws = async (name, fn, re) => {
    count++;
    try { await fn(); fails.push(`${name}: did not throw`); } catch (e) { if (re && !re.test(e.message)) fails.push(`${name}: wrong error "${e.message}"`); }
  };

  // ---------- answer key ----------
  {
    const k = G.parseKey('1. A\n2) c\n3 B 2\n4 A/C\n5 ACD\n6 A+C 2 partial\n7 BD exact\n8 *\n9 -\n# comment\nABCDA', 14, 5);
    eq('key errors', k.errors, []);
    eq('q1', k.items[0], { accept: 'A', points: 1, mode: 'normal', match: 'one' });
    eq('q2 lower case', k.items[1].accept, 'C');
    eq('q3 points', k.items[2].points, 2);
    eq('q4 either', [k.items[3].accept, k.items[3].match], ['AC', 'one']);
    eq('q5 select all', [k.items[4].accept, k.items[4].match], ['ACD', 'all']);
    eq('q6 partial', [k.items[5].points, k.items[5].scoring], [2, 'partial']);
    eq('q7 exact', k.items[6].scoring, 'exact');
    eq('q8 free', k.items[7].mode, 'free');
    eq('q9 drop', k.items[8].mode, 'drop');
    eq('unnumbered continue', k.items.slice(9, 14).map((i) => i.accept).join(''), 'ABCDA');
    const bad = G.parseKey('1. F\n2. ?\n3.', 3, 5);
    ok('choice beyond range is an error', bad.errors.some((e) => /beyond E/.test(e)));
    ok('nonsense is an error', bad.errors.some((e) => /not a valid answer/.test(e)));
    ok('empty answer is an error', bad.errors.some((e) => /no answer/.test(e)));
    const warn = G.parseKey('1. A\n1. B\n99. C', 3, 5);
    ok('repeat warns', warn.warnings.some((w) => /already given/.test(w)));
    ok('out of range warns', warn.warnings.some((w) => /outside/.test(w)));
    ok('missing warns', warn.warnings.some((w) => /No key for questions 2-3/.test(w)));
    const mixed = G.parseKey('1. C', 2, [3, 5]);
    ok('per-question choice counts', mixed.errors.length === 0);
    ok('per-question limit', G.parseKey('1. D', 1, [3]).errors.length === 1);
    eq('multi set', [...G.multiSelectSet(k)], [5, 6, 7]);
    eq('key to text', G.keyToText(['A', '', 'BC']), '1. A\n2. -\n3. BC\n');
    eq('ranges', G.compressRanges([1, 2, 3, 5, 7, 8]), '1-3, 5, 7-8');
  }

  // ---------- scoring ----------
  {
    const it = (a, m, sc) => ({ mode: 'normal', accept: a, match: m, points: 1, scoring: sc });
    const c = G.creditFor;
    eq('exact all', c(it('ACD', 'all'), 'ACD', 'exact'), 1);
    eq('exact missing one', c(it('ACD', 'all'), 'AC', 'exact'), 0);
    eq('partial one wrong', c(it('ACD', 'all'), 'ACE', 'partial'), 1 / 3);
    eq('partial never negative', c(it('ACD', 'all'), 'BE', 'partial'), 0);
    eq('either accepts one', c(it('AC', 'one'), 'C', 'exact'), 1);
    eq('either rejects both', c(it('AC', 'one'), 'AC', 'exact'), 0);
    eq('per-item partial wins', c(it('ACD', 'all', 'partial'), 'AC', 'exact'), 2 / 3);
    eq('free', c({ mode: 'free' }, '', 'exact'), 1);
    eq('drop', c({ mode: 'drop' }, 'A', 'exact'), null);
    const key = G.parseKey('1. A\n2. B 2\n3. -', 3, 4);
    const s = G.scoreAnswers(['A', 'C', 'D'], key, 3, 'exact', 0);
    eq('score', [s.score, s.possible, s.correct], [1, 3, 1]);
    const h = G.scoreAnswers(['A', 'B', ''], key, 3, 'exact', 0, { points: 4.5, possible: 5 });
    eq('written points added', [h.score, h.mc, h.hand, h.possible], [7.5, 3, 4.5, 8]);
    const hn = G.scoreAnswers(['A', 'B', ''], key, 3, 'exact', 0, { points: NaN, possible: 5 });
    eq('written points not entered', [hn.score, hn.possible], [3, 8]);
    const t = G.scoreAnswers(['A', 'B', ''], key, 3, 'exact', 2);
    eq('total points cap', [t.possible, t.percent], [2, 150]);
  }

  // ---------- CSV ----------
  {
    eq('csv quoting', G.toCSV([['a,b', 'c"d', ' e', 'x\ny']]), '"a,b","c""d"," e","x\ny"\r\n');
    eq('csv formula guard', G.toCSV([['=HYPERLINK("http://x")', '+1+1', '-cmd', '@SUM(A1)', '\tx']]),
      `"'=HYPERLINK(""http://x"")",'+1+1,'-cmd,'@SUM(A1),'\tx\r\n`);
    eq('csv numbers untouched', G.toCSV([['-2', '+3', '4.5', -2]]), '-2,+3,4.5,-2\r\n');
    eq('csv parse', G.parseCSV('a,"b,c"\r\n"d""e",f\n\n'), [['a', 'b,c'], ['d"e', 'f']]);
    eq('csv parse tabs', G.parseCSV('a\tb\nc\td'), [['a', 'b'], ['c', 'd']]);
    eq('csv parse BOM', G.parseCSV('﻿a,b'), [['a', 'b']]);
  }

  // ---------- layout codes ----------
  {
    const book = L.codebook('config');
    let bad = 0;
    for (let i = 0; i < book.values.length; i += 37) {
      const bits = L.encodeCode2(book.values[i]);
      // Flip 3 bits: the code corrects them.
      for (const j of [1, 9, 22]) bits[j] ^= 1;
      const top = L.softDecode('config', bits, bits.map(() => 1), 1);
      if (JSON.stringify(book.values[top[0].index]) !== JSON.stringify(book.values[i])) bad++;
    }
    eq('config code corrects 3 errors', bad, 0);
    for (const key of [1, 2, 511, 1023]) {
      const bits = L.encodeKey2(key);
      bits[5] ^= 1; bits[30] ^= 1;
      const top = L.softDecode('key', bits, bits.map(() => 1), 1);
      eq(`key ${key} round trip`, L.codebook('key').values[top[0].index], key);
    }
    eq('legacy config round trip', L.decodeCode(L.encodeCode({ numQuestions: 40, numChoices: 5, idDigits: 4 })), { numQuestions: 40, numChoices: 5, idDigits: 4 });
    eq('legacy key round trip', L.decodeKey(L.encodeKey(777)), 777);
    ok('validate rejects 0 questions', L.validateConfig({ numQuestions: 0, numChoices: 5, idDigits: 4 }).length > 0);
  }

  // ---------- saved data ----------
  {
    eq('normalize id', S.normalizeId('  Smith.12@School.EDU '), 'smith.12');
    eq('id parts', S.idParts({ id: 'smith.0012' }), { num: '12' });
    const r = S.assignKeys([{ key: 5 }, { key: 5 }, {}, { key: 2000 }]);
    eq('keys unique and in range', r.map((s) => s.key), [5, 1, 2, 3]);

    const v1 = {
      roster: [{ id: 'A.1', name: 'Ada' }, { name: 42 }, null],
      exams: [{ id: 'e1', title: '{red|Quiz}', results: [{ id: 'r1', studentId: '0012', answers: ['A', 'Q', 5] }] }],
      activeExamId: 'nope',
    };
    const d = S.sanitize(JSON.parse(JSON.stringify(v1)));
    eq('migrated version', d.version, S.SCHEMA);
    eq('bad students dropped', d.roster.map((s) => s.id), ['a.1']);
    eq('name from title', d.exams[0].name, 'Quiz');
    eq('v1 studentId became num', d.exams[0].results[0].num, '12');
    eq('bad answers blanked', d.exams[0].results[0].answers, ['A', '', '']);
    eq('active exam repaired', d.activeExamId, 'e1');
    ok('unknown fields dropped', !('studentId' in d.exams[0].results[0]));

    const evil = S.sanitize({
      version: 2, roster: [{ name: 'x'.repeat(5000), id: '<b>' }],
      exams: [{ id: '"><img src=x>', results: [{ id: '<svg onload=1>', hold: { note: 'n' }, hand: '3', num: '1<2', flags: [{ q: 'x', type: '<i>' }] }], colors: { title: 'red;background:url(x)' }, numQuestions: 1e9 }],
      settings: { keepScans: 'everywhere' },
    });
    ok('exam id replaced', /^[a-z0-9]+$/i.test(evil.exams[0].id));
    ok('result id replaced', /^[a-z0-9]+$/i.test(evil.exams[0].results[0].id));
    eq('name capped', evil.roster[0].name.length, 120);
    eq('bad color dropped', evil.exams[0].colors, {});
    eq('question count clamped', evil.exams[0].numQuestions, 255);
    eq('num digits only', evil.exams[0].results[0].num, '12');
    eq('hand coerced', evil.exams[0].results[0].hand, 3);
    eq('setting defaulted', evil.settings.keepScans, 'stored');
    await throws('newer version refused', () => S.sanitize({ version: 99, roster: [], exams: [] }), /newer version/);
    await throws('not a backup', () => S.sanitize({ hello: 1 }), /not a LambdaGrader backup/);
    eq('migrations cover every version', S.MIGRATIONS.length, S.SCHEMA - 1);
  }

  // ---------- locked backups ----------
  {
    const data = { version: 2, roster: [{ id: 'secret.1', name: 'Private Person' }], exams: [] };
    const text = await B.pack(data, 'correct horse');
    ok('locked file hides names', !text.includes('Private') && !text.includes('secret.1'));
    const obj = JSON.parse(text);
    ok('locked format', obj.locked && obj.kdf.iterations >= 600000 && obj.cipher.name === 'AES-256-GCM');
    eq('unlock', await B.unpack(text, async () => 'correct horse'), data);
    await throws('wrong passphrase', () => B.unpack(text, async () => 'wrong'), /Wrong passphrase/);
    const tampered = JSON.stringify(Object.assign({}, obj, { data: obj.data.slice(0, -4) + 'AAAA' }));
    await throws('tampered file', () => B.unpack(tampered, async () => 'correct horse'), /Wrong passphrase|changed/);
    await throws('weak settings refused', () => B.unpack(JSON.stringify(Object.assign({}, obj, { kdf: { ...obj.kdf, iterations: 10 } })), async () => 'x'), /invalid settings/);
    eq('plain backup', JSON.parse(await B.pack(data, '')), data);
    const a = JSON.parse(await B.pack(data, 'p')), b = JSON.parse(await B.pack(data, 'p'));
    ok('fresh salt and iv', a.kdf.salt !== b.kdf.salt && a.cipher.iv !== b.cipher.iv);
  }

  return { count, fails };
})();
