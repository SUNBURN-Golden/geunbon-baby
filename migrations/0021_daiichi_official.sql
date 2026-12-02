-- 다이치 공식 온라인 쇼핑몰 상품 상세의 소비자가를 카탈로그에 등록한다.
INSERT INTO models (id, brand, name, category, importer, official_price, source_url, checked, verify_level, note) VALUES
  ('model-44', '다이치', '원픽스 360 플러스', 'car_seat', '(주)다이치S&B', 990000, 'https://www.babyseatmall.net/?act=shop.goods_view&CM=11695', '2026-12-02', 'page_body', ''),
  ('model-45', '다이치', '블리바 360 시즌2', 'car_seat', '(주)다이치S&B', 640000, 'https://www.babyseatmall.net/?act=shop.goods_view&CM=11779', '2026-12-02', 'page_body', ''),
  ('model-46', '다이치', '블리바 픽스 에어 i-Size 바구니', 'car_seat', '(주)다이치S&B', 470000, 'https://www.babyseatmall.net/?act=shop.goods_view&CM=11646', '2026-12-02', 'page_body', ''),
  ('model-47', '다이치', '브이가드 토들러 시즌3 에어', 'car_seat', '(주)다이치S&B', 550000, 'https://www.babyseatmall.net/?act=shop.goods_view&CM=11205', '2026-12-02', 'page_body', ''),
  ('model-48', '다이치', '브이가드 주니어 시즌3 에어', 'car_seat', '(주)다이치S&B', 470000, 'https://www.babyseatmall.net/?act=shop.goods_view&CM=11207', '2026-12-02', 'page_body', ''),
  ('model-49', '다이치', '블리바 360 프로 에어', 'car_seat', '(주)다이치S&B', 500000, 'https://www.babyseatmall.net/?act=shop.goods_view&CM=11664', '2026-12-02', 'page_body', ''),
  ('model-50', '다이치', '이노픽스 프라임 주니어', 'car_seat', '(주)다이치S&B', 169000, 'https://www.babyseatmall.net/?act=shop.goods_view&CM=11405', '2026-12-02', 'page_body', ''),
  ('model-51', '다이치', '블리바 카시트 모듈러 시스템', 'car_seat', '(주)다이치S&B', 990000, 'https://www.babyseatmall.net/?act=shop.goods_view&CM=11659', '2026-12-02', 'page_body', ''),
  ('model-52', '다이치', '더 스페이스 휴대용 유모차', 'stroller', '(주)다이치S&B', 820000, 'https://www.babyseatmall.net/?act=shop.goods_view&CM=10601', '2026-12-02', 'page_body', '')
ON CONFLICT(id) DO NOTHING;
