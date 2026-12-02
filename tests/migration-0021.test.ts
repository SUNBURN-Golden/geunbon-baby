import { readFile } from 'node:fs/promises';
import { expect, test } from 'vitest';
import { buildSeedSql } from '../scripts/seed-sql';
import { api, execute, migrate } from './helpers/deal-timestamps';
import { memoryD1 } from './helpers/sqlite';

const expected = ([
  [44, '원픽스 360 플러스', 'car_seat', 990000, 11695],
  [45, '블리바 360 시즌2', 'car_seat', 640000, 11779],
  [46, '블리바 픽스 에어 i-Size 바구니', 'car_seat', 470000, 11646],
  [47, '브이가드 토들러 시즌3 에어', 'car_seat', 550000, 11205],
  [48, '브이가드 주니어 시즌3 에어', 'car_seat', 470000, 11207],
  [49, '블리바 360 프로 에어', 'car_seat', 500000, 11664],
  [50, '이노픽스 프라임 주니어', 'car_seat', 169000, 11405],
  [51, '블리바 카시트 모듈러 시스템', 'car_seat', 990000, 11659],
  [52, '더 스페이스 휴대용 유모차', 'stroller', 820000, 10601],
] as const).map(([id, name, category, official_price, cm]) => ({
  id: `model-${id}`, brand: '다이치', name, category, importer: '(주)다이치S&B', official_price,
  source_url: `https://www.babyseatmall.net/?act=shop.goods_view&CM=${cm}`,
  checked: '2026-12-02', verify_level: 'page_body',
}));

test('0021 adds nine public Daiichi models and preserves existing catalog rows on replay', async () => {
  const { db, close } = memoryD1();
  try {
    await migrate(db, '0020');
    await execute(db, buildSeedSql().sql);
    const catalog = () => db.prepare('SELECT * FROM models ORDER BY id').all();
    const before = (await catalog()).results;
    expect(before).toHaveLength(43);

    const migration = await readFile(new URL('../migrations/0021_daiichi_official.sql', import.meta.url), 'utf8');
    await execute(db, migration);
    const after = (await catalog()).results;
    expect(after).toHaveLength(52);
    expect(after.filter(model => model.brand !== '다이치')).toEqual(before);

    const response = await api(db)(`models?brand=${encodeURIComponent('다이치')}`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ data: expected });

    await db.prepare("UPDATE models SET note = '재검수 메모' WHERE id = 'model-44'").run();
    const reviewed = await catalog();
    await execute(db, migration);
    expect(await catalog()).toEqual(reviewed);
  } finally {
    close();
  }
});
