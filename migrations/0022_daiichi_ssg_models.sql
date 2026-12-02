-- 다이치 공식몰 상품 상세의 소비자가와 행사에서 확인된 모델명을 등록한다.
INSERT INTO models (id, brand, name, category, importer, official_price, source_url, checked, verify_level, note) VALUES
  ('model-53', '다이치', '브이가드 토들러 플러스 아이사이즈', 'car_seat', '(주)다이치S&B', 590000, 'https://www.babyseatmall.net/?act=shop.goods_view&CM=11757', '2026-12-02', 'page_body', ''),
  ('model-54', '다이치', '브이가드 주니어 플러스 아이사이즈', 'car_seat', '(주)다이치S&B', 510000, 'https://www.babyseatmall.net/?act=shop.goods_view&CM=11772', '2026-12-02', 'page_body', ''),
  ('model-55', '다이치', '리노 접이식 절충형 유모차+블리바 픽스 에어 바구니 회전형 카시트 ISOFIX', 'stroller', '(주)다이치S&B', 1520000, 'https://www.babyseatmall.net/?act=shop.goods_view&CM=11736', '2026-12-02', 'page_body', '')
ON CONFLICT(id) DO NOTHING;
