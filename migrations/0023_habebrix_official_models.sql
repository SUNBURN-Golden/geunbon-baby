-- 위틀집 에센루 상품 상세의 소비자가와 상품구성을 반영한다.
UPDATE models SET importer='주식회사 에센루', official_price=99000, source_url='https://whittlezip.com/product/%EB%B0%94%EB%9E%8C%EA%B0%9C%EB%B9%84-%EC%95%84%EA%B8%B0%EC%B2%B4%EC%9C%A1%EA%B4%80-%EC%8B%A0%EC%83%9D%EC%95%84%EC%84%A0%EB%AC%BC/48/',
  checked='2026-12-04', verify_level='page_body', note='소비자가 99,000원 · 상품구성 아기체육관'
WHERE id='model-42' AND official_price IS NULL;

INSERT INTO models(id,brand,name,category,importer,official_price,source_url,checked,verify_level,note) VALUES
  ('model-56','하베브릭스','신생아 아기 모빌','play_gym','주식회사 에센루',200000,'https://whittlezip.com/product/%ED%95%98%EB%B2%A0%EB%B8%8C%EB%A6%AD%EC%8A%A4-%EC%8B%A0%EC%83%9D%EC%95%84-%EC%95%84%EA%B8%B0-%EB%AA%A8%EB%B9%8C-%ED%9D%91%EB%B0%B1-%EC%BB%AC%EB%9F%AC-%EC%9D%B8%ED%98%95-%EB%AA%A8%EB%B9%8C%EA%B1%B0%EC%B9%98%EB%8C%80-%ED%8F%AC%ED%95%A8-%EC%96%91%EB%B0%A9%ED%96%A5-%ED%9A%8C%EC%A0%84/74/','2026-12-04','page_body','소비자가 200,000원 · 상품구성 모빌풀세트')
ON CONFLICT(id) DO NOTHING;
