# DeepSeek 공개 웹 전용 수집기 (아가마중)

Instagram·Threads **로그인/팔로/스크래핑 없음**. 기존 `PoliteFetcher`(robots·호스트 deny·속도 제한)만 사용하고, DeepSeek API(`DEEPSEEK_API_KEY`, 모델 `DEEPSEEK_MODEL`)로 공개 HTML에서 공구·가격 필드를 추출한다. 키는 박스 환경변수에만 둔다.

## 범위

- 유모차, 트립트랩/하이체어, 카시트, 플레이짐·모빌(예: 하베브릭스), 아기띠(예: 아티포페)
- 미확인 가격은 `"정보 없음"` (발명 금지)
- 파서 수정은 **제안 JSON만** `proposals/`에 기록 (`self_edit: false`). `crawler/lib/external/*` 및 규칙 파서는 런타임이 수정하지 않는다.

## 상태·출력

### 공구 데몬의 모델 폴백

`run.mjs daemon`과 `once`에서 `EXTRACTION_PROVIDER=auto`가 기본값입니다. DeepSeek가 401, 402, 403, 429, 5xx를 반환하거나 연결, 타임아웃, 서버 백오프로 호출할 수 없으면 현재 사이클의 추출을 Codex로 전환합니다. 다음 시간 단위 사이클에 DeepSeek를 다시 시도합니다. 서버가 보낸 유효한 `Retry-After`가 남아 있으면 만료될 때까지 기다립니다.

- `EXTRACTION_PROVIDER=codex`는 추출을 Codex로 지정합니다. `EXTRACTION_PROVIDER=deepseek`는 추출을 DeepSeek로 지정하며, DeepSeek가 실패해도 Codex로 대체하지 않습니다(대체 없이 해당 호출이 실패하고 다음 사이클에 다시 시도합니다). `auto`에서만 Codex 대체가 일어납니다.
- 두 번째(검증) 판독은 `VERIFICATION_PROVIDER_CHAIN`(기본 `qwen,codex,deepseek`) 순서로 시도합니다. Qwen을 사용할 수 없으면(백오프, 401·402·403·429·5xx, 네트워크, 타임아웃 등) Codex가, Codex도 사용할 수 없으면(실행 불가·타임아웃 등) DeepSeek가 원문 증거만으로 별도 판독합니다. 각 판독은 독립적이며 앞 판독 결과를 받지 않습니다. 가격·마감일·구성·공식 정가·페이지 재확인 규칙은 두 판독에 모두 적용됩니다.
- 같은 사이클에서 사용 불가로 확인된 판독기는 다음 상품에서 다시 호출하지 않습니다. `fallback_reason`에는 실제 판독 전에 건너뛴 단계가 `>`로 이어지며(예: `qwen_402>codex_spawn`), `verification_provider`에는 실제로 판독한 모델이 기록됩니다.
- 검증 대체 DeepSeek 호출은 검증 역할의 예산(`offers.json`의 `providers.verification`)으로 집계되고, 요청 파라미터는 DeepSeek 추출 프로필을 사용합니다. 운영에서 Codex 호출을 없애려면 `EXTRACTION_PROVIDER=deepseek`, `VERIFICATION_PROVIDER_CHAIN=qwen,deepseek`를 설정합니다.
- Codex CLI는 `PATH` 또는 `CODEX_OFFER_BINARY`로 지정합니다. `gpt-6.2-sol`을 사용하며 추론 수준은 추출 역할 `high`, 검증 역할 `medium`입니다(`VERIFICATION_CODEX_REASONING_EFFORT`로 변경, 기본 `medium`). 캡처한 텍스트만 전달합니다. 검색과 셸을 비활성화하며 한 번에 한 호출을 실행합니다. 10분이 지나거나 데몬을 중지하면 자식 프로세스를 종료합니다.
- `offers.json`의 추출·검증 프로필별 예산은 해당 역할의 HTTP 호출과 Codex 호출을 합산합니다. SQLite 사용량 기록에서는 모델별 호출·토큰을 집계합니다. 사용량 미확인 호출에는 예약 토큰을 적용합니다.
- `heartbeat.json`과 `offer-heartbeat.json`에는 현재 사이클의 모델, 폴백 사유, 후보·추출·전송·등록 수와 모델 사용량이 나옵니다. `cycle-audit.jsonl`은 첫 후보 처리 시점과 사이클 종료 시점을, `outcomes.jsonl`은 개별 호출 및 판독 결과를 기록합니다. 공구 데몬 행은 `collector: "offers"`로 확인할 수 있습니다.

기본 디렉터리: `DEEPSEEK_WEB_STATE_DIR` 또는 `.local/deepseek-web/`

| 파일 | 설명 |
|------|------|
| `memory.json` | v5: `cycle`(틱별 예산)·`lifetime`(누적)·`observed_urls`/`pending_urls`·`gone_urls`(404/410 URL)·`fetch_retry_after`(호스트별 재시도 시각)·`rotation`(카테고리 공정 로테이션·공식 페이지 방문 기록) |
| `cycle-audit.jsonl` | 틱 종료 시 cycle↔lifetime 감사 로그 (기존 파일 이어쓰기) |
| `outcomes.jsonl` | 추출·차단·중복·리스팅 enqueue 등 zero/부분 결과 사유 |
| `review-queue.jsonl` | `pending` 검수 큐 |
| `heartbeat.json` | 최신 하트비트 (`collection_status`, `halt_reason`, `heartbeat_fresh`는 **쓰기 시점** 기준) |
| `validation-artifact.json` | 마지막 틱 스냅샷 — `heartbeat_fresh=true`만으로 **현재 라이브 상태를 증명하지 않음** |
| `proposals/*.json` | 파서 수정 제안 |

**예산과 수집 한도** — `budget.max_tokens_per_run`은 틱당 2,000,000토큰, `budget.max_requests_per_run`은 틱당 1,000회, `budget.max_completion_tokens`는 호출당 8,192토큰이다. `memory.max_queue_urls`는 5,000, `selection.max_pangpang_detail_per_cycle`은 200, `fetch.min_interval_ms`는 2,000이다. `lifetime`에는 감사용 누적 사용량을 기록한다. v1 `memory.json`의 `token_spent`와 `requests_spent`는 `lifetime`으로 이전된다.

공개 페이지의 404/410은 정규화된 URL을 `gone_urls`에 기록하고 대기열과 카테고리 정보에서 제거한다. 재발견·캐시 복구 시 해당 URL을 건너뛴다. 페이지 또는 robots.txt의 403/429는 응답 호스트의 유효한 `Retry-After`까지 요청을 보류하며, 헤더가 없거나 유효하지 않으면 응답 수신 시점부터 10분 뒤 재시도한다. robots.txt의 보류가 끝나면 같은 틱에서도 해당 origin의 다음 URL을 처리하기 전에 robots.txt를 다시 조회한다. robots.txt의 404/410은 페이지 접근을 허용한다. 다른 HTTP 오류와 요청·본문 타임아웃은 재시도 가능한 URL 결과로 기록한다. 실패한 URL은 모델을 호출하지 않으며 같은 틱에서 다음 URL을 처리한다.

**09pangpang:** 검색·홈 리스팅 HTML은 모델 호출 없이 **설정 범위(유모차·하이체어·카시트·플레이짐·아기띠)에 맞는** `/post/` 만 `pending_urls`에 넣는다. `/post/...?pid=&source=search` 추적 파라미터는 canonical 시 제거한다. `outcomes.jsonl`은 `raw_product_count`와 `scope_counts`를 분리 기록한다.

**실패 메커니즘(2026-11-08 육아템 검색 증거):** HTML 30카드인데 `productCount:0`이었던 이유는 listing용 `?pid=&source=search` 링크가 `canonicalUrl`에서 거부돼 파서가 전부 `policy_block` 처리했기 때문이며, 스코프 필터 문제가 아니었다. 수정 후 동일 fixture에서 `raw_product_count:30`, `scoped_candidate_count:0`(액세서리·광의 육아용품만) → `listing_scope_no_core` + 허용된 핵심 검색 URL 제안.

**근본템 카탈로그:** `crawler/deepseek-web/geunbon-catalog.json` — 카테고리·브랜드·별칭·공개 검색어. daemon은 `rotation.search_cursor`로 **카테고리별** `/search/r/` URL을 라운드로빈. 틱 리포트 `coverage`에 검색·listing·extracted·rotation·official 카운트. **v2(2026-11-12 검수 정밀화):** 각 상품에 `brand_aliases`(브랜드 토큰만)를 두고, 카탈로그 매칭은 **브랜드 토큰이 직접 보일 때만** 성립한다(아베크→Lovevery, 익싸 스위브→Nuna MIXX 같은 브랜드 무시 매핑 불가; 매칭 실패는 `null` 유지). 판매자 핸들 속 브랜드 단어(`@the_ergo_official`)나 `에르고`·`믹스` 같은 일반 명칭은 브랜드 증거가 아니며, listing 본문 텍스트는 브랜드 판단에서 제외해 카드 제목·카테고리만 식별에 쓴다. `category_rules`는 **중립 기본 블록리스트**다: `식품`, `생활가전`, `테크가전` 등 명시된 첫 세그먼트와 `키즈` 하위의 `장난감/완구`, `간식/베이커리` 등 리프만 거부하고(슬라임·가습온풍기·초콜릿 공구 제외), `유아용품`·`유모차`·`카시트`·빈 값은 중립으로 통과한다.

**09pangpang (운영):** `listing_discovery`는 URL별 정책 버전·마지막 시도를 기록한다. **마이그레이션·정책 버전 미기록 observed listing**은 한 번 listing fetch/discovery를 허용한다(누적 `lifetime`·`observed_urls` 유지). 캐드 내 재시도는 `listing_refresh_min_ms`(기본 10분). 그 외 observed listing은 모델·불필요 fetch 없이 `idle_dedup` / `halt_reason: dedup_observed_seed`로 보고한다(`blocked` 아님).

## 카테고리 로테이션과 공식 페이지 레인

**공정성:** `config.json`의 `selection.max_pages_per_cycle`(기본 12), `category_quota_per_cycle`(기본 1), `legacy_budget_per_cycle`(기본 1)로 틱 작업량을 제한한다. 순수 플래너 `rotation.ts`가 두 단계로 고른다.

1. **공식 방문:** due 공식 페이지를 카테고리 라운드로빈으로 가장 먼저 선택한다. 방문 전용·저빈도(기본 6시간)라 카탈로그 쿼터를 소비하지 않는다.
2. **혼합 로테이션:** 카테고리마다 틱당 최대 `category_quota_per_cycle`개의 pending 상세를 고르고, 작업이 없는 카테고리는 검색 1건을 고른다. 검색이 같은 로테이션 윈도우에 참여하므로 한 카테고리의 backlog가 모든 슬롯을 차지해 검색 전용 카테고리를 굶길 수 없다. 남은 pending은 다음 틱으로 넘어간다.
3. **Legacy:** `legacy_budget_per_cycle`을 예약하고 남는 슬롯은 미분류 작업에 쓴다. 시작점은 `rotation.legacy_cursor`로 회전해 한 URL이 예약 슬롯을 독점하지 못한다.

카테고리 순서는 `rotation.category_cursor`로 틱마다 회전한다. 매 틱 전체 pending 큐를 처리하지 않으며, 공정성 보장은 `categoryCap = max_pages_per_cycle - min(legacy_budget_per_cycle, legacy_work)`, `categoriesPerCycle = max(1, floor(categoryCap / category_quota_per_cycle))`, `N = ceil(C / min(categoriesPerCycle, categoryCap))`이다(예: 6개 카테고리, 2페이지, quota 1 → 3틱; 1페이지 → 6틱). 공식 방문이 예산을 모두 쓰는 틱은 이 N 계산에서 제외하고 다음 틱에 카테고리가 이어진다. 카테고리/쿼터/예산 정책이 바뀌면 `rotation.category_digest`가 달라져 커서만 초기화되고 `official_visits` 이력은 유지된다. 운영자 명시 URL과 `dry_run`은 플래너를 우회하며 커서를 전진시키지 않는다. `scope_categories`에서 제거된 카테고리의 pending 상세는 legacy 작업으로 취급해 큐에 영구히 남지 않는다.

**공식 페이지 레인(방문 전용):** `official_sources` 11건은 `seed/models.json`에서 파생했고 모두 `enabled:false`다. 활성화된 항목은 `SourceRegistryStore.decide()`가 허용할 때만 방문하며, 승인·시드·권한 변경은 하지 않는다. `PoliteFetcher`가 robots.txt를 실시간 확인하고, 리다이렉트를 포함한 **매 요청 직전**에 도메인 정책과 레지스트리 범위를 다시 검사한다. 방문 결과는 `official_visits`, `coverage.official`, `outcomes.jsonl`에 기록한다. HTML은 `candidateDecision`·모델 추출·추출 캐시·`pending_urls`/`observed_urls`로 절대 전달하지 않는다. 재방문 주기는 `official_recheck_ms`(기본 6시간)다. 공식 방문에도 404/410 제외와 403/429 호스트 보류를 적용하며, 다른 실패는 15분 뒤 재시도한다.

- D.THRONE는 `https://www.dthrone.com/102/?idx=58`의 `idx`를 `canonicalUrl`이 지원하지 않아 11건에서 제외했다.
- BabyBjörn URL은 레지스트리 경로 정규식이 요구하는 **끝 슬래시를 유지한 raw URL**로 fetch하고, 식별자 비교에만 슬래시가 제거된 `canonicalUrl`을 쓴다.
- 공식 정가는 registry에서 승인된 공식 상품 페이지에서 확인한다.

## 상태 보존 업그레이드

운영자는 아래 supervision 안내에 따라 절대 경로 state와 호스트 시크릿을 보존한다. v1 누적 예산과 v2/v3/v4 업무 상태는 v5로 이행한다. 상태 파일을 삭제해 재시작하지 않는다. 브랜치 전환·게시·운영 재시작은 이 구현 작업에서 수행하지 않는다.

**`once`·`daemon`은 `COLLECTOR_DB` 필수**(없거나 읽을 수 없으면 `collector_db_required` / `collector_db_unavailable` / `domain_state_unavailable`). 정책은 **fetch 직전·리다이렉트 후·모델 직전**마다 재확인한다.

- **호스트별 `domain_state.stopped`** (예: `momcalendar.com`): 해당 호스트·서브도메인·리다이렉트 목적지만 차단. 다른 허용 도메인은 계속 수집한다. DB를 수정/삭제하지 않는다.
- **전역 긴급 중단**: `collector_meta` id `deepseek_web:emergency_stop` 에 `{ "stopped": true, "reason": "..." }` 가 있을 때만 `once`/`daemon` 전체가 `emergency_stop`으로 즉시 실패한다.

## PM2 (Linux, 부모 런타임 활성화)

```sh
export PATH="$PWD/node_modules/node/bin:$PATH"
# 박스에서: export DEEPSEEK_API_KEY=...  (이 README/저장소에 넣지 말 것)
# 모델: export DEEPSEEK_MODEL=<박스에서 검증한 DeepSeek 모델 id>
# (기본 프로필 deepseek-flash; 활성화 전 아래 모델 프로필 이행 절차로 호스트에서 확인)
# 필수(once/daemon): export COLLECTOR_DB=/path/to/collector.sqlite

pm2 start crawler/deepseek-web.ecosystem.config.cjs
pm2 pid agamajung-deepseek-web          # 실제 PID 확인
pm2 logs agamajung-deepseek-web --lines 20

# 1회 오프라인 검증 (네트워크·API 없음)
DEEPSEEK_API_KEY=mock npm run deepseek-web -- dry-run

# 1회 실제 실행 (공개 GET + API — 운영자만)
# DEEPSEEK_API_KEY는 박스에만 설정
npm run deepseek-web -- once https://www.stokke.com/KOR/ko-kr/

# 중지
pm2 stop agamajung-deepseek-web

# 롤백(등록 해제)
pm2 delete agamajung-deepseek-web
```

출력 카운트·하트비트 freshness 확인:

```sh
cat .local/deepseek-web/validation-artifact.json
cat .local/deepseek-web/heartbeat.json
```

## 테스트

```sh
export PATH="$PWD/node_modules/node/bin:$PATH"
npm test -- tests/deepseek-web-*.test.ts
```

## 원격 브랜치 `dev-daemon/45-deepseek-web-harness-*`

GitHub에 해당 브랜치 아티팩트는 없었다. 본 패키지는 `main`의 공개 페치·검증 규칙을 재사용해 최소 복구 구현이다. dev-daemon `VERDICT` 파싱 이슈는 `tools/dev-daemon/stages.ts`의 기존 수정(#81)을 그대로 사용한다.

## Supervision, heartbeat and recovery (Linux only)

Scope assumption: this repair targets **`agamajung-deepseek-web`**. Repository entry points support that identity; the historical process name and exact cause of the November 9–10 outage have not been independently confirmed. `collector-scheduler.mjs` is the separate local scheduler, and `collector.mjs` is its review CLI. The scheduler/watchdog retains `autorestart: false`. `agamajung-crawler.service` starts Instagram and must not be reused for DeepSeek. No site/Cloudflare execution or IG/Threads automation is involved.

`crawler/deepseek-web.ecosystem.config.cjs` runs one fork, restarts unexpected exits after **60 seconds**, and has no watch or cron restart. `min_uptime: 120000` and `max_restarts: 20` bound repeated startup failures (the uptime window must exceed the restart delay). PM2 eventually leaves persistently failing startup in `errored`; an operator must fix storage/runtime/ownership and explicitly restart it. Collection initialization and API failures remain inside the daemon and retry without process churn. SIGTERM/SIGINT cancel waits and active requests; the 60-second shutdown allowance remains.

The following are **future host operations**, not actions performed by this task. Use the same dedicated Linux account, Node runtime, PM2 home and repository cwd at boot. Inject `COLLECTOR_DB`, `DEEPSEEK_API_KEY`, and optional existing model selection through the host secret mechanism. Do not print PM2 environment dumps or place credentials in config or command history. Use an absolute, private persistent state directory outside disposable checkouts:

```sh
export DEEPSEEK_WEB_STATE_DIR=/var/lib/agamajung/deepseek-web
# Operator provisions this directory for the dedicated account and injects secrets separately.
pm2 start crawler/deepseek-web.ecosystem.config.cjs
pm2 save
pm2 startup
# Follow PM2's generated service-install command for that account/runtime.
# After reboot, verify registration and actual heartbeat activity:
pm2 pid agamajung-deepseek-web
npm run deepseek-web -- status
```

Re-run `pm2 save` after intentional registration changes. The saved process list and host secret injection must survive reboot; registering an app without boot service setup does not provide boot recovery. Back up state together; do not delete `memory.json`, `backoff.json`, ownership DB or audit files to “fix” a failure. This task does not start/reload operational processes, configure boot services, or claim production recovery.

### Heartbeat contract

Path: **`${DEEPSEEK_WEB_STATE_DIR}/heartbeat.json`**, default **`<configured repository cwd>/.local/deepseek-web/heartbeat.json`**. Every owned cycle publishes a start and terminal snapshot, including DB/policy/emergency-stop/config/memory initialization failures. Writing requires writable safe storage and acquired writer ownership. If either fails, a fixed diagnostic is emitted, no model calls occur, and the prior heartbeat is preserved. Unknown historical totals and unread queue size are `null`.

Schema 2 retains the schema-1 cycle ID, PID/mode, `heartbeat_at`, effective `cycle_interval_ms`, KST ISO `cycle_started_at_kst`/`cycle_ended_at_kst` (`+09:00`), `outcome`/fixed `reason`, attempted/succeeded model calls, provider-reported token subtotal, complete token total or `null`, `usage_complete`, extraction/review counts, `backoff`, and `last_completed_cycle`. `items_extracted` counts normalized in-scope results before dedup; `items_sent_to_review` counts confirmed new appends. Legacy `extractions` still counts review appends; `review_pending` is queue size. Existing report budget/coverage/listing/proposal/block fields retain their normal meanings.

`validation-artifact.json` shares the terminal snapshot's cycle ID and retains `profile`, `validated_at`, and warning fields. Each file uses private temporary files, fsync, rename and directory fsync; the two replacements are not simultaneous. Unsafe paths/symlinks are rejected. Deprecated `heartbeat_fresh`/`heartbeat_age_ms` describe write time only.

Recovery preserves a killed running cycle as `interrupted`, with actual end time **unknown**, a separate `interruption_observed_at_kst`, and `counts_complete: false`. Durable counters may undercount work performed immediately before a kill. `last_completed_cycle` retains the prior terminal summary while the next cycle runs. Waiting on backoff does **not** refresh cycle timestamps.

### Model backoff and accounting

Only typed **DeepSeek model API** HTTP 402/429 triggers persisted backoff, never public-source 429. `backoff.json` holds schema, allowlisted reason/status, consecutive failure count, failure time and deadline. Delays are **1h → 2h → 4h → 6h → 6h…**, including mixed 402/429 sequences. The first qualifying error stops further model calls. The daemon stays alive, waits until the deadline, then retries automatically. `once` returns immediately during backoff without opening the collector DB or making requests. Restarting preserves the deadline.

A successful completion response clears the sequence durably before more model work, even if later parsing/enqueueing fails. No-call policy/DB/emergency-stop/budget/empty/dedup cycles and other network/model failures neither increment nor clear it. An expired deadline with no call waits one normal interval; there is no busy loop. Current-cycle `reason` and unresolved `backoff` are separate. Corrupt or unwritable control state fails closed and retries initialization at normal cadence.

`memory.json` **v5** is the accounting checkpoint. It persists cycle/call intent before invocation, checkpoints acknowledged usage together with a bounded validated result receipt before cache promotion or review appends, and stores a terminal checkpoint. One atomic replacement folds lifetime totals, sets `finalized_cycle_id`, retains a terminal summary/pending audit row, and clears the active budget. Recovery finishes the pending `cycle-audit.jsonl` append once, verifies duplicate IDs/content, repairs only a matching incomplete trailing append, fsyncs, and clears the intent before another cycle. Conflicting audit rows fail closed. v1 totals and v2 business state are retained; nonzero v2 active counters require matching existing audit/lifetime totals or explicit reconciliation.

Missing, negative, fractional or unreported token counts are unknown, never zero. Totals may be explicitly derived from both valid components. `deepseek_tokens_reported` is the known subtotal; `deepseek_tokens_used` is `null` if any call lacks accounting. A successful response with unknown usage keeps its reservation and stops the cycle with `usage_unknown`; reservations are not billed totals. A response lost before its durable settlement cannot prove exact provider billing. In-flight uncertainty survives recovery. Cap values, admission/reservation arithmetic and known-usage settlement rules remain unchanged; caps are per cycle and lifetime totals are cumulative audit values. The separate collector cost ledger is unchanged.

`writer-ownership.sqlite` is separate from `COLLECTOR_DB`, with a singleton record protected by short `BEGIN IMMEDIATE` transactions. Daemon ownership lasts through waits/backoff. PID, Linux start ticks, boot ID, acquisition time and random token identify the writer. Proven dead/reused-PID/previous-boot/repeatedly verified zombie owners become reclaimable after **30 seconds**; unverifiable, malformed, future-dated or permission-denied owners fail closed. Release matches only the caller token. Concurrent `once` returns `writer_busy`, or a read-only backoff report if a valid deadline is active, without overwriting the daemon's heartbeat. Never manually delete the ownership record while a writer might be alive.

Dry-run uses a newly created temporary directory by default and ignores the operational state override. An explicit test state directory is supported but cannot equal the configured operational directory. It cannot clear operational backoff or overwrite the operational heartbeat.

### Read-only status

```sh
npm run deepseek-web -- status
npm run deepseek-web -- status --json
```

Status dispatch precedes runner/store initialization: no database, queue, writer ownership, directory creation, writes or network calls. Credentials and `COLLECTOR_DB` are unnecessary; a read-only state directory works. It reads the heartbeat and timing environment only.

Freshness is `now - heartbeat_at > 2 * cycle_interval_ms`. Exactly two intervals is fresh; default ten-minute cadence becomes stale at twenty minutes plus 1ms. The saved interval defines freshness. The expected `DEEPSEEK_WEB_DAEMON_MS` (default `600000`, integer `1000..86400000`) is separately compared and `interval_mismatch` reports both; there is no competing 15-minute freshness setting. Invalid schema/required fields/timestamps, future snapshots, unknown interval, legacy snapshots, missing/corrupt/unreadable files report unknown freshness.

Exit codes: **0** fresh/valid/matching interval, **1** stale/valid/matching interval, **2** missing/invalid/unreadable/mismatched interval. Fresh activity can still have a failed outcome; long backoff can be both **stale** and **backoff scheduled**. Status reports KST times, outcome/reason, call/token/item counts, completeness and retry deadline.

### Offline acceptance

```sh
export PATH="$PWD/node_modules/node/bin:$PATH"
npm test -- tests/deepseek-web-*.test.ts tests/collector-run-lock.test.ts tests/collector-scheduler.test.ts tests/collector-watchdog.test.ts tests/source-registry-*.test.ts tests/external-robots.test.ts --maxWorkers=2
npm run lint
npm run typecheck
# Standalone Linux PM2 harness, isolated PM2_HOME/temp DB/state/logs, blocked network:
# Uses pm2 on PATH by default; optionally DEEPSEEK_TEST_PM2=/absolute/path/to/pm2
node --import tsx tests/helpers/deepseek-web-pm2-acceptance.mjs
```

The harness tests cycle updates, real SIGKILL/new PID with the production restart delay, singleton writer reclamation after grace, persisted backoff through restart, and read-only stale status. It starts/kills only its temporary PM2 daemon and deletes only its own temporary state. Unit/child-process tests inject clocks, clients and failures, including accounting/audit crash windows; they do not prove the historical outage's cause or operational installation health. Robots/ToS, momcalendar host/subdomain/redirect stops, source registry gates, privacy, emergency stop and review/publication rules are unchanged.


## Filtered Flash extraction and durable result reuse (Linux only)

The Linux collector owns URL discovery, canonical identity, scope filtering, cache state and human review. These changes do not add execution to Next.js/Cloudflare, alter D1/R2 or status-sync payloads, run the scheduler/Instagram worker, or publish deals.

The bounded work order is canonicalize/deduplicate → current domain/robots policy → fetch/revalidate → deterministic discovery and preparation → candidate decision → compatible result-cache lookup → current policy → budget admission on a miss → Flash → validate and checkpoint usage/result → cache promotion → idempotent review/proposal delivery. Detail URLs explicitly supplied or rediscovered are fetched again; `observed_urls`, `modeled_post_urls` and pending reviews are histories, not evidence of unchanged content. Listing cadence is retained. Budget denial leaves the miss pending while discovery and result-cache hits continue; emergency stop and scheduled model 402/429 backoff still stop work.

### Candidate and preparation contract

`candidate-filter.ts` version 3 requires a checked-in catalog product, an enabled category and group-buy evidence in one product region. Diapers/formula and accessory-only titles are excluded first. A detail page whose own status badge reads `종료`(또는 단독 `마감`)is rejected as `candidate_ended` before matching, evidence or any model call — a closed deal never reaches review. Source categories blocked by the catalog's `category_rules` blocklist are rejected as `candidate_excluded_category`, and catalog matching is brand-required (v2 above), so a seller handle or a generic line word alone can no longer map a product. The 09pangpang adapter requires its exact numeric post identity, one article and one identifying heading, plus seller/schedule fields or explicit group-buy text. Other HTML requires one product microdata region, article or main region with one identifying heading, and `공구`/`공동구매` wording in the title or an offer/schedule/conditions block. `공구 아님`, `공동구매 아님`, `공구 없음` invalidate their textual evidence. Ordinary retail discounts, navigation, recommendations, seller names and discovery hints cannot establish product identity. Price and end date may be missing.

No whole-document matching, rendering or OCR fallback is used. Rejections have fixed `candidate_*` codes, including `candidate_ended`, `candidate_empty`, `candidate_evidence_unavailable` and `candidate_preparation_limit`. Unsupported JavaScript/image evidence makes zero model calls. Offline positive and negative fixtures are in `tests/deepseek-web-cache.test.ts` and `tests/deepseek-web-review-precision.test.ts`.

`page-content.ts` uses the bounded HTML parser, removes scripts/forms/private/hidden and unrelated regions, and inspects privacy/injection lines before collapsing insignificant whitespace. Its immutable prepared text orders identity, source offer/schedule fields and description; raw date evidence is preserved. The source's own status badge (`text-status-*`) is read as `deal_status`(`종료`/단독 `마감` → `ended`, `예정` → `scheduled`, `오픈` → `open`; 텍스트로 분류하고 클래스 접미사나 페이지 전체의 `마감` 문구는 신호가 아님)but never enters the prepared text, prompt or content hash — a pure badge flip reuses the cached result, and any content change re-prepares and re-decides. The 12,000-character cutoff happens once. `preparation_truncated` records limited extraction coverage. Changes only outside this text reuse the result when candidate eligibility is unchanged. Discovery catalog hints never enter the prompt, normalization or cache identity.

### Cache and conditional requests

`extraction-cache/entries/<cache_key>.json` stores bounded, versioned candidate proof, sanitized validated results, original extraction time and pending delivery information. Raw HTML and provider responses are never stored. `extraction-cache/urls/<url_contract_key>.json` records the latest observed representation, exact fetch URL, safe ETag/Last-Modified and separate revalidation time. There is no TTL/LRU eviction in this change.

- `content_hash`: SHA-256 of the exact UTF-8 prepared text sent to Flash.
- `contract_hash`: SHA-256 of stable serialized provider/profile/parameters, immutable instructions/schema, prompt/preparation/privacy/identity/filter/validation versions, catalog and scope configuration.
- `cache_key`: SHA-256 of stable serialized canonical final URL, content hash and contract hash.
- `url_contract_key`: SHA-256 of canonical URL, contract hash and the fixed HTTP request representation.

**2026-11-11 검수 정밀화 버전:** preparation 3, candidate filter 3, catalog 2. `contract_hash`가 세 버전과 카탈로그 전체를 직렬화에 포함하므로 추출 캐시 계약은 1회 전환되고, 관찰된 URL은 다음 틱에 한 번씩 다시 가져온다(검수 이력·인간 결정·라이브 상태는 불변). 종료 감지는 deepseek-web `preparePage`에만 있다. 공용 파서 `crawler/lib/external/pangpang.ts`(`PANGPANG_VERSION`)와 외부 파이프라인·pre-storage 검증은 변경하지 않는다 — 종료 리스팅 카드는 상세 fetch 후 모델 호출 전에 거부된다(`candidate_ended`, `outcomes.jsonl`의 기존 `candidate_rejected` 기록 사용).

An entry is fsynced before its pointer is published. Missing/stale indexes and well-formed dangling pointers use unconditional fetch plus hash lookup. Corrupt, unreadable, symlinked or identity-inconsistent state fails closed with `extraction_cache_unavailable`; do not delete state to conceal a failure. A fresh 200 invalidates the old reuse pointer before parsing/model work, so incomplete or ineligible replacements cannot leave stale conditional reuse enabled. Historical content remains addressable by hash; the URL pointer follows observation order.

Safe validators are transmitted unchanged only for a reusable result and its exact request URL. They never go to robots or any redirect destination. Cross-origin redirects remain refused. Compatible 304 responses reuse the result after current policy checks; an unusable 304 receives exactly one unconditional GET, then `source_response_invalid` if still unusable. A 200 always compares prepared content regardless of validator changes.

### Model profile migration and stable prefix

The checked-in `flash` profile selects provider ID `deepseek-flash`, disabled thinking, JSON-object output and an 8,192-token completion limit. `DEEPSEEK_MODEL` selects a configured profile ID, provider ID or approved alias. An unregistered override, including legacy `deepseek-chat`, fails with `deepseek_model_profile_unverified` before requests; it is never silently mapped to Flash.

Before operational activation, the operator must verify the target account/gateway's model ID and supported parameters using its provider documentation/model inventory and dashboard. Register that verified ID in `config.json` under `model.profiles` with a unique profile ID, explicit aliases, `thinking: {"type":"disabled"}` and the unchanged completion limit, then set the selector through the host environment. Keep secrets in the host secret mechanism. If an existing `deepseek-chat` override is present, replace it with a verified selector or register it only after the host confirms that exact alias serves the approved Flash profile. This implementation performs no live completion, operational restart or activation.

DeepSeek's public [Chat Completions documentation](https://api-docs.deepseek.com/api/create-chat-completion/) lists `deepseek-flash` and disabled thinking. That establishes the public API contract, not account/gateway availability. Claude Code model-catalog warnings do not validate or invalidate this direct HTTP integration and require no Claude Code configuration changes here.

Every request has the same immutable system instructions followed by immutable user schema/rules, canonical URL, then `untrusted_source_data` with the prepared text last. No cycle time, mutable hints, hashes or catalog dump enters the prefix. Provider [context caching](https://api-docs.deepseek.com/guides/kv_cache/) is best effort; the local result cache is what guarantees zero repeated calls after durable valid-result acknowledgement.

### Results, recovery and review

Only strictly schema-valid, privacy-safe results (including `in_scope:false`) enter the cache. Empty, malformed, truncated, schema-invalid and transport/HTTP failures remain retryable. Source URL and observation date are collector metadata. Acknowledged usage is settled even if validation fails.

Memory v5 holds one bounded pending-result receipt alongside the existing call/accounting checkpoint; it adds no billing ledger. Recovery under writer ownership promotes that receipt before beginning another cycle. The cache then owns pending delivery, and deferred pages return through current source/robots/candidate checks. Failure to promote blocks model work. Finalization preserves the receipt. A result lost before acknowledgement remains uncertain; exactly-once provider billing is not claimed.

Review rows carry content/contract hashes, deterministic delivery ID, predecessor, change reason and extraction/observation times. The same effective revision adds nothing. Cross-URL duplicate detection compares a normalized **offer key** (2026-11-12): catalog product id(없으면 브랜드+모델 정규화), 판매자 핸들(`@somda.park` / `somda.park` / `@somda.park (인스타그램)` 동일), 확인된 거래 창(없으면 공백 제거 period), 최상위 가격, 정렬된 번들 항목. Raw 모델명 문구·period 띄어쓰기·사은품 표현 차이만 다른 같은 오퍼는(하베브릭스 838368/845247/839301 3중 큐잉)하나로 합쳐진다; 항목 가격·옵션 변경은 여전히 별도 검수 행을 만든다. Changed content and historical-content returns append new pending transitions; approved/rejected and legacy rows remain intact. Pending counts resolve the latest revision per canonical URL. A valid out-of-scope transition after an existing deal is visible for human review. Proposals use cache key plus proposal-rule version, so delivery retries add no duplicate files. Nothing publishes or changes a human decision automatically.

### Cycle metrics and compatibility

Heartbeat schema 2, validation artifacts, audit snapshots and read-only status add `deepseek_prompt_cache_hit_tokens`, `deepseek_prompt_cache_miss_tokens`, `deepseek_completion_tokens`, `cache_usage_complete`, `extraction_cache_hits`, `extraction_cache_misses`, `candidate_pages_accepted` and `candidate_pages_rejected`. Provider cache-hit and cache-miss counts must be nonnegative safe integers summing to valid prompt tokens. Missing/inconsistent breakdowns are unknown (`null`); completion and existing total-usage completeness remain independent. Zero-call cycles report zero tokens. Local reuse does not add prior call usage, and provider-cached input still consumes the existing caps without a billing discount.

Schema-1 heartbeats and validated memory versions 1–4 remain readable. Missing historical metrics become unknown, including embedded active/terminal/last-cycle snapshots. Existing pending audit rows are replayed byte-for-byte without enrichment; totals and recovery controls remain authoritative. New diagnostics expose fixed codes for cache, receipt, profile, result, review, proposal and source-response failures, never raw exceptions or provider/cache contents.

The offline acceptance suite uses injected clients/responses/clocks and temporary state. SIGKILL tests cover acknowledgement, entry/index writes, review/proposal delivery, receipt clearing and prior accounting/audit windows. No operational queue edits or live API requests are part of verification.


## Checked facts and weekly review

All new results run the pure Linux `crawler/lib/deal-fact-check.ts` pass against the
exact bounded `preparePage().text` supplied to Flash. Text beyond `PAGE_TEXT_LIMIT`,
model quotations/notes and discovery hints cannot verify facts. Normalized, complete
monetary tokens support safe integer KRW amounts; missing, mismatched, ambiguous or
invalid facts become actual JSON nulls. The checker does not replace a failed amount,
sum components or calculate a discount. Regular prices remain seller evidence and
never establish official MSRP authority.

Checked dates retain written year/month/day and day/hour/minute/second precision.
Yearless dates keep `year:null`. A year can propagate only across an unambiguous
written range, and an unsupported model year fails. Independently verified endpoints
survive a mismatch in the other endpoint. Contradictory ranges retain a diagnostic
quote and null schedules. The existing Instagram `extractDates` year-roll behavior
is separate and unchanged.

`deal-facts@1` / checked schema 1 records source URL, exact-text SHA-256, observation
instant, KST observation year, truncation, and bounded sanitized quotations with
UTF-16 offsets into that exact text. Every field has a value or a fixed failure
reason (`missing`, `not_found`, `ambiguous`, `invalid`, `contradictory_range`). A valid
envelope records that checking ran even when all fields are null. Source HTML and
provider responses are never included. Receipt/cache limits remain 48,000 bytes.

Raw validation precedes checking, checked validation and proposal construction,
then receipt version 2 is assigned and checkpointed with acknowledged usage. Cache
entry version 2 is required for reuse/304, proposals and checked review delivery.
Contract hashes include the checker/schema/interpretation versions. Memory v4 accepts
both receipt versions through separate original/checked validators. Recovery validates
the durable receipt; it does not re-run source verification without source text.

Version-1 entries/receipts remain readable and recoverable with accounting intact.
They cannot supply checked cache hits, conditional reuse or new review/proposal
outputs. An authorized revisit requires a fresh fetch and model call. Existing review
rows and human decisions remain untouched; read projections expose null facts and
`needs_fact_check`. Substantive comparison uses checked amounts/date components and
precision, including checked-versus-legacy status, without raw period wording or
quotation formatting. Source-content transitions and historical returns retain their
revision provenance and delivery IDs.

```sh
npm run deepseek-web -- weekly-review
npm run deepseek-web -- weekly-review --json
```

This command reads one validated `review-queue.jsonl` snapshot before runner/runtime
initialization. It needs no credentials, SQLite, writer ownership, writable state,
network, model, recovery or delivery operations. A missing queue is an empty packet
without directory creation; corrupt/incomplete JSONL fails without repair or partial
output. Exit 0 includes an empty packet; exit 2 uses `weekly_review_invalid_arguments`
or `weekly_review_unavailable`.

The packet captures one generation clock and uses Monday 00:00 KST through next
Monday exclusively. It resolves the latest revision per canonical URL first, omits
approved/rejected/out-of-scope revisions, and excludes `future_week` starts or `ended`
deadlines even when another fact is missing. Open-ended starts older than seven KST
calendar days remain reviewable with `possibly_ended`. Date-only ends remain valid
through their KST day, and explicit times expire once passed. Yearless screening uses
the recorded observation year without changing facts; cross-year and adjacent-year
December/January interpretations produce `year_ambiguous` and cannot screen on their
uncertain endpoints. Eligibility ages on every invocation without a model call.

JSON and human output include the captured time/week bounds, checked facts, missing
fields, warnings, exclusions, unique excluded-record counts, overlapping reason counts,
and separate decision/out-of-scope omissions. Legacy facts are never described as
rechecked. The existing October sample-page/mock-completion pair verifies positively
but is excluded as ended against the November 10 acceptance clock.

Manual `scripts/promote-external.mjs --from-review-queue=...` passes checked price and
schedule values, including explicit nulls, to candidate ingest and promotion using
only the exact ingest acknowledgement ID. Yearless or legacy facts promote as null.
Fully dated facts without a source time map to KST start-of-day or inclusive end-of-day
(`23:59:59.999`); local evidence retains original precision. Omitted promotion dates
keep candidate fallback, null clears it, valid timestamps replace it, and invalid
supplied values fail. A cleared candidate deadline cannot drive date-derived
`source_ended`. Publication remains an explicitly invoked human operation.

New offline regression suites: `deal-fact-check`, `deepseek-web-weekly-review`,
`external-checked-facts`, `review-promotion-facts`, plus the cache/recovery and
promotion/API suites. The weekly subprocess guard forbids runtime/cache/store loading,
network and state writes, and compares directory entries and queue bytes. The daemon
owns execution of these suites and repository validation/build checks.

## Verified deal prices

With `DEAL_PRICE_VERIFICATION=1`, the Linux runner verifies prices alongside metadata delivery. It captures the product region once, filters it for privacy, then sends the same bounded text independently to direct DeepSeek Flash and `qwen4-max-preview`. Price, deadline precision, and configuration must be present in the corresponding labeled source spans. The regular list price requires a separate authorized product page and two independent readings of that page. Usage settlement covers every attempted completion, including unusable output after a successful response. The workflow retains fixed outcomes and filtered evidence.

An official comparison requires one matching `price_variants` entry for an enabled product page. Each entry has a variant ID, catalog ID, exact configuration and optional source-visible SKUs. The catalog supplies brand and model aliases. Selected option rows and product headings must support the configuration and the whole-item price. Match the actual product path against the manufacturer/importer registry rules and approve the `official_msrp` field for that scope and expiry. The configured standalone beech and oak Tripp Trapp variants require current registry approval before use. Authorization is checked before every comparison fetch and every redirected request. Cache reuse requires a current authorized fetch and matching approval, verifier, model IDs, and source URLs and hashes.

Price sidecars bind to the queue revision and its prepared source hash. The manual promotion CLI accepts the current queue line and rechecks the official approval against `COLLECTOR_DB` before sending its evidence and before promotion. Regenerate older sidecars under the current verifier. For manual promotion by candidate ID, pass the reviewed ID with `--price-evidence-id` and its revision with `--expected-revision`. After changing official-source approval, sync the current registry scopes to the site. [Price-source synchronization](../README.md#검증-가격-수집과-일회성-백필)

With `AGAMAJUNG_API_URL` and `INGEST_TOKEN` configured, scheduled price-verification runs reserve one page slot to revisit an approved external offer, including archived offers and offers awaiting initial or replacement proof. The runner rotates through site targets, checks domain and robots policy, and stores a six-hour revisit deadline by default. The official page is checked even when the offer is unchanged. The site can renew unchanged facts, stage new observations, and invalidate other deals that depend on a contradicted official comparison. An explicit closure on an otherwise identical capture moves the deal to the archive using its last verified comparison. The site keeps observation revisions and still requires human review for changed prices, deadlines, or configurations.

Alibaba documents the Singapore Token Plan endpoint and `qwen4-max-preview` for interactive coding tools. The Linux host owner must verify account availability and permission for automated use before activation. The Qwen credential is read at runtime on Linux. No credential or raw provider response belongs in the sidecar. [Qwen model configuration](https://www.alibabacloud.com/help/en/model-studio/qwen-code)

Missing official coverage and price disagreements are review outcomes. A retryable provider failure retains the last evidence and leaves the source available for a later cycle, subject to existing request and token caps. Recover with the same state directory and current source approvals. The continuous collector uses direct social readers and checks the exact Threads permalink and author. [Threads and backfill operations](../README.md#검증-가격-수집과-일회성-백필)

The checked-in configuration maps the standalone Stokke chairs below. The live registry supplies approval, and the other product pages still need exact variant mappings. The synchronization command reports any remaining entries individually after mappings are configured.

- `stokke-tripp-trapp-1001`
- `stokke-tripp-trapp-4952`
- `stokke-tripp-trapp-newborn-complete`
- `stokke-yoyo3-frame-last-chance`
- `bugaboo-fox-5-renew`
- `bugaboo-butterfly-2`
- `babybjorn-bouncer-bliss`
- `babybjorn-bouncer-balance-soft`
- `babybjorn-carrier-harmony`
- `babybjorn-carrier-one-air`
- `babybjorn-carrier-mini`

## 연속 수집과 게시

`npm run deepseek-web -- daemon`은 SQLite에서 due URL을 하나씩 claim하고 상품 cursor를 이어서 처리합니다. `once [url...]`는 같은 코드로 한 번 처리합니다. 스케줄의 등록값 `DEEPSEEK_WEB_DAEMON_MS=600000`은 배포 호환을 위해 유지합니다. 실제 유휴 대기 시간은 `offers.json`의 `idle_tick_ms`이며 기본값은 1000입니다. `status --json`의 `offer_idle_tick_ms`를 확인합니다.

`offers.json`에서 `null`과 생략은 무제한, 0은 해당 범위 작업 중지입니다. `source_limits`는 기본값보다 우선합니다. 페이지 및 상품 건수는 source와 KST 시간별 cycle에 귀속됩니다. 모델 호출은 run, cycle, KST 날짜, 누적 범위에 귀속됩니다. 응답 크기, 출력 토큰, 전송 타임아웃은 개별 요청에 적용합니다.

`offers.json`의 AI 예산은 추출과 검증에 **각각** 적용합니다. 같은 역할의 대체 모델 호출도 합산합니다. 기본 한도는 KST 한 시간당 60회·100만 토큰, 하루당 240회·400만 토큰입니다. 하루 탐색 3회와 수집 3회에 균등 배분하면 역할별로 실행당 평균 40회이며, 작업이 몰린 시간에는 60회까지 허용합니다. 기본 예약량 14,048토큰(입력 추정 12,000 + 최대 출력 2,048)으로 60회에 842,880토큰이 필요하므로 긴 입력에도 여유가 있습니다. 단가가 없어 금액 한도는 비워 둡니다.

환경 변수로 두 역할의 해당 한도를 함께 덮어쓸 수 있습니다. 일간 한도는 `AGAMAJUNG_AI_DAILY_CALL_CAP`과 `AGAMAJUNG_AI_DAILY_TOKEN_CAP`, 시간별 한도는 `AGAMAJUNG_AI_CYCLE_CALL_CAP`과 `AGAMAJUNG_AI_CYCLE_TOKEN_CAP`입니다. 미설정 시 파일 값을 사용합니다. 0 이상인 안전한 정수만 십진 숫자로 입력합니다. 빈 문자열, 공백, 음수, 소수 등은 설정 로드 시 `invalid_offer_config` 오류로 거부합니다.

호출 전에 토큰을 예약하고 응답 후 실제 사용량으로 정산합니다. 사용량을 알 수 없으면 예약량을 유지합니다. 요청이 한도를 넘으면 `offer_provider_budget` 경고에 역할·기간·한도 종류를 남기고 해당 요청을 중단합니다. 수집기는 계속 실행되며 시간별 한도는 매시 정각, 일간 한도는 KST 자정에 갱신됩니다.


상품마다 공구가, 승인된 공식 페이지의 정가, KST 마감일, 카탈로그 구성, 원문, 모델 판독 일치를 확인합니다. 두 판독은 같은 개인정보 필터링 원문을 독립적으로 읽습니다. 보류 코드는 `missing_offer_price`, `missing_deadline`, `configuration_mismatch`, `missing_official_coverage`, `source_unavailable`, `qwen_disagrees`와 가격 표시 제외 코드입니다. `model-1` 너도밤나무와 `model-2` 오크는 별도의 공식 경로와 구성으로 묶습니다. 현재 Linux registry 승인 및 사이트의 비어 있지 않은 동기화 영수증이 필요합니다. 접수된 근거가 무효화되면 사이트가 해당 가격 바인딩을 해제합니다.

Linux에서 수집과 관리 토큰을 각자의 비밀 파일에서 읽고, HTTPS 사이트의 해당 API 경로로만 보냅니다. 시간별 `metrics-hourly.jsonl`은 완료된 KST 시간대의 조회와 제품·게이트·영수증·모델 사용량을 집계합니다. 사용량이나 비용을 확인할 수 없는 호출은 별도로 집계합니다. Instagram 429, checkpoint, 본인 확인, 2FA 경보는 즉시 같은 파일에 기록됩니다.

### 상품 영역과 추출 중단 점검

공개 웹의 상품 본문 준비 버전은 5, 영역 digest는 `product-region@3`입니다. 이전 영역과 digest가 다르면 페이지 커서가 처음부터 재개될 수 있습니다. 기존 요청·상품·호출·토큰 상한을 적용하며 큐나 캐시를 일괄 삭제할 필요가 없습니다.

`cycle-audit.jsonl`에서 `collector="offers"`, `phase="completed"`인 행만 합산합니다. `first_candidate`는 중간 기록입니다. heartbeat의 `admission_by_source`는 현재 사이클, `last_completed_cycle.admission_by_source`는 직전 완료 사이클을 보여 줍니다. 최종 응답 hostname 64개까지 구분하고 추가 출처는 `__other__`로 합칩니다.

1. `pages_prepared`는 정상 상품 응답의 파싱 횟수입니다. `zero_region_pages`는 캠페인 필터 전에 영역이 하나도 없던 횟수입니다. 검색·목록에서 조기 반환한 경우, 접근 실패, 부모·생존·공식가 재조회는 제외합니다. 같은 호스트에서 5회 이상 파싱하고 매번 영역이 없었던 완료 사이클이 연속 두 번이면 `outcomes.jsonl`에 `type="warning"`, `code="zero_region_pages"`와 호스트·사이클·건수를 남깁니다. 합산 버킷은 경고에서 제외합니다.
2. `regions_prepared`는 필터 전 영역 수, `target_regions`는 그중 `other`를 제외한 수입니다. `regions_seen`은 초기 필터 통과 후 수입니다. `no_campaign_by_family`의 총합은 `no_campaign_before_product`와 `no_campaign_at_admission`의 합입니다. 완료 24개 사이클에서 출처별로 `other`를 뺀 탈락 수를 `target_regions`가 양수일 때 그 값으로 나눠 비교합니다. 커서 재개 시 페이지 전체를 다시 준비하므로 상세 처리 시점과 표본 수가 다를 수 있습니다. 09pangpang의 공구 본문과 Nuna 등 공식몰의 상시 판매를 구분해 조사합니다.
3. `extraction_admitted`는 추출 진입 수입니다. 공구 근거가 있는 대상의 가격·마감 단서는 조건부로 유예하며 둘 다 없으면 실질적인 본문이 필요합니다. `deferred_clues`와 신규 revision의 `evidence.family`, `evidence.admission.deferred`를 확인합니다. 유예 상품은 첫 판독에서 공구가·정가·확정 마감의 원문 근거를 확보해야 독립 판독을 진행합니다. 최종 승인에는 두 판독 일치와 승인된 공식가 근거가 계속 필요합니다.
4. 실제 호출은 `product_families`의 `extraction_attempted`·`verification_attempted`, `providers`, `outcomes.jsonl`의 `type="model_call"`, `role`, `provider`, `attempted=true`를 대조합니다. 진입 후 호출이 없으면 캐시·예산·provider 상태를 확인합니다. 판독이 재개돼도 공식가 승인과 구성이 준비되지 않으면 `missing_official_coverage`로 검증 성공이 0건일 수 있습니다.

#### 09pangpang 진행 중 게시물 확인

공구 데몬은 최종 응답이 `https://09pangpang.com/post/<숫자>`인 대상 상품에 한해 본문에 공구 문구가 없어도 후보로 봅니다. 제목만 있거나 공구를 명시적으로 부정하는 글은 제외합니다. 종료·다음 주 일정과 단순 전달 글은 추출하지 않습니다. 연도 없는 일정의 기간 외 판정은 차단에만 사용하며 오픈일로 마감을 만들지 않습니다. 구매 링크는 판매 페이지 처리 시 원문을 다시 읽고 상품명·판매자·링크·종료 여부를 확인합니다.

배포 후 대상 글이 관찰된 첫 완료 사이클과 이후 완료 24개 사이클에서 위 기준으로 `admission_by_source["09pangpang.com"]`의 `target_regions`, `extraction_admitted` 합계가 각각 0보다 큰지 확인합니다. `deferred_clues`와 `product_families.car_seat.extraction_attempted`도 대조합니다. `providers["deepseek-flash"].attempted` 합계가 양수여도 공식가 조사나 검증 호출이 포함될 수 있습니다. 같은 `cycle_id`의 `outcomes.jsonl`에서 `collector="offers"`, `type="model_call"`, `role="extraction"`, `provider="deepseek-flash"`, `attempted=true`, `evidence="offer"`인 호출이 한 건 이상인지 확인합니다. 진입 후 호출이 없으면 캐시 적중, 누적 상한, 호출 예약과 provider backoff를 확인합니다.

#### 09pangpang 분류명 전용 제목 거르기

숫자 상세 글에서 구매 링크를 발견하고 기존 진입 조건과 판매자 종료 일정을 확인한 뒤, 추출 전에 제목을 검사합니다. 제품군과 구분자만 남는 제목은 `category_only_title`로 거릅니다. 선두의 `[상품]`, `영통 베이비하우스`, `베이비하우스`는 공백 차이를 허용해 제외합니다. 브랜드·모델이나 알 수 없는 단어가 남으면 기존 판정을 유지합니다. `키즈 > 유모차/카시트`를 본문으로 인정하는 동작도 그대로입니다.

아래와 같은 검사를 통과한 저장본에서 해당 제품군의 구체적인 상품과 게시물의 KST 시작일·종료일이 일치하면 기존 유예를 유지합니다. 양쪽에 시각이 있으면 시각도 비교합니다. 관련 공구 상품이 있지만 일정과의 대응이 불분명한 경우에도 기존 판정을 따릅니다. 저장본이 없거나 매장 소개·후기 이벤트·일반 판매가·다른 기간의 상품만 있으면 분류명 전용 제목을 거릅니다. 추가 요청은 없으며 판매자 자료로 기존 차단을 해제하거나 판독 원문과 가격·마감 근거를 보충하지 않습니다.

완료 사이클에서 `product_families`의 해당 제품군별 `prefilter_rejected_by_reason.category_only_title`을 확인합니다. 해당 revision의 `failures`에는 기존 누락 사유도 남고 `evidence.admission.deferred`는 빈 배열입니다. 같은 상품의 추출·검증 호출이 없는지 대조합니다.

#### 09pangpang 판매자 일정으로 종료된 글 거르기

가격이나 마감 단서가 유예된 상세 글은 현재 상품의 유일한 구매 링크와 같은 `parent`·`locator`의 `purchase` 관계를 확인합니다. 공개 접근과 출처 정책이 허용하는 `link.inpock.co.kr`, `inpk.link`의 Linux SQLite 수집본만 읽습니다. 일정 확인을 위한 추가 요청은 없습니다.

`OPEN` 또는 `SOON` 구획 안에 시작·종료 시각과 상품명이 인접하고 상품이 한 번만 확인되면 KST 종료 시각이 지난 뒤에만 `ended`로 거릅니다. 허그파파 다이얼핏 PRO 아기띠는 판매자가 ‘허그 파파 아기띠’로 줄여 쓴 경우도 허용합니다. 연도가 없으면 양 끝이 수집일 전후 31일 안에 있어야 합니다. 상위 글과 날짜가 충돌하거나 상품·일정이 불명확하면 기존 추출 흐름을 유지합니다. 판매자 본문과 일정은 상위 글의 AI 입력, 가격·마감 근거, 게시 종료 증명에 추가하지 않습니다.

- 15분은 재확인 예약 간격입니다. 종료 필터는 응답 관측 후 60분까지 유효하며 최초 수집 전에는 적용되지 않습니다.
- `offer_runtime`의 `seller-schedule:v1:` 키는 새 작업을 점유할 때 무효화합니다. 허용된 리디렉션과 복수 영역은 한 응답의 모든 영역을 저장한 경우에만 사용합니다. 판매자 페이지는 최대 16개 영역까지 기존 상세 처리량 한도 안에서 함께 처리합니다. 실패·잘림·부분 처리 시 이전 기록을 재사용하지 않습니다.
- 키가 없는 기존 기록은 요청 URL과 같은 최신 revision의 저장 시각과 단일 영역 digest를 확인합니다. 이 digest는 선별된 영역에 대한 값이므로 원본 HTML 전체나 리디렉션을 입증하지 않습니다.

운영 확인 시 신규 글의 `offer_product_revisions.failures`에서 `ended`, `evidence.admission.deferred`에서 빈 배열을 확인하고 같은 사이클과 상품의 추출·검증 `model_call`이 없는지 대조합니다. 기존 종료 필터도 같은 사유를 쓰므로 판매자 일정의 영향은 해당 구매 관계와 당시 수집본을 함께 확인합니다.
