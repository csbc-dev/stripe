# stripe-checkout Specification

## 1. Overview

`stripe-checkout` は Stripe 決済を CSBC アーキテクチャに載せる。CSBC 分類上は **Case C(browser-anchored execution Shell)** に属する。

- **なぜ Case C か**: Stripe Elements の card input は PCI / XSS 隔離のため iframe として DOM に mount される必要があり、これは WebSocket 越しにサーバー Core へ委譲できない platform-anchored execution である。
- **なぜ Core が必要か**: PaymentIntent / SetupIntent の作成には `STRIPE_SECRET_KEY` が必須で、これをブラウザに渡せば PCI / 認可の両方で破綻する。webhook 検証も同様にサーバー側でしか成立しない。

### s3-uploader との同型性

`s3-uploader` と構造的に双子。

| 観点 | s3-uploader | stripe-checkout |
|---|---|---|
| 機密 payload | file bytes | card detail(number / CVC / exp) |
| データ経路 | Browser → presigned URL → S3(直送) | Browser → Elements iframe → Stripe(直送) |
| control plane | WebSocket(sign / complete) | WebSocket(createIntent / notify) |
| サーバー通過量 | O(connections), not O(bytes) | O(connections), not O(card ops) |

「機密 payload はサーバーを経由させず、control plane だけ WebSocket で」というパターンがそのまま適用される。

---

## 2. Design Principles

1. **Data plane bypass** — card data は Stripe Elements iframe が直接 Stripe に送る。`stripe-checkout` の JS、アプリの JS、我々のサーバーのいずれも card number / CVC に触れない。
2. **Core owns secrets** — `STRIPE_SECRET_KEY` はサーバー Core のみが保持。webhook signature 検証もサーバー Core。
3. **Publishable key は Shell が持つ** — `pk_live_...` は公開情報なので Shell / config 経由で可。
4. **Control plane over WebSocket** — intent 作成依頼、confirmation 結果の通知、webhook 起因の状態更新のみが流れる。
5. **amount の決定権はサーバー** — Shell から来た値は**ヒント**として扱い、サーバー側の `registerIntentBuilder` が最終値を決める(未登録なら `createIntent` RPC は失敗する)。
6. **Provider abstraction は v1 では載せない** — Stripe 専用として最短で出す。PayPal / Square / Adyen は `payment-abstract` 抽象として将来上載せする。

---

## 3. Architecture

```
┌──────────────────────────────── BROWSER (Shell) ─────────────────────────────┐
│                                                                               │
│   <stripe-checkout mode="payment" amount-value="1980" amount-currency="jpy">     │
│                                                                               │
│   ┌─────────────────────┐        ┌───────────────────────────────────┐       │
│   │  StripeShell        │        │  Stripe Elements (iframe)          │       │
│   │  (HTMLElement)      │◄──────►│  - card number                     │       │
│   │                     │ mount  │  - CVC                             │       │
│   │  status             │        │  - expiry                          │       │
│   │  loading            │        │  (JS からは touch 不可)            │       │
│   │  amount             │        └────────────────┬──────────────────┘       │
│   │  paymentMethod      │                         │  confirmPayment           │
│   │  intentId           │                         │  (clientSecret)           │
│   │  error              │                         │                           │
│   └──────────┬──────────┘                         │                           │
│              │ cmd: requestIntent                 │                           │
│              │ cmd: reportConfirmation            ▼                           │
└──────────────┼──────────────────────┐     ┌─────────────┐                    │
               │ WebSocket            │     │  api.stripe.com              │    │
               ▼                      │     │  (card detail 直送)          │    │
                                      │     └─────────────┘                    │
┌──────────────────────────────── SERVER (Core) ───────────────────────────────┐
│                                                                               │
│   StripeCore (EventTarget)                                                    │
│   ├─ createPaymentIntent / createSetupIntent  (uses STRIPE_SECRET_KEY)        │
│   ├─ registerIntentBuilder((req, ctx) => options)   ← amount 決定点          │
│   ├─ registerWebhookHandler(type, handler, { fatal })                         │
│   └─ handleWebhook(rawBody, signatureHeader)  ← app の HTTP ルートから呼ぶ   │
│                                                                               │
│   (秘密鍵と clientSecret は Core 内部にのみ存在)                             │
└───────────────────────────────────────────────────────────────────────────────┘
                       ▲
                       │ webhook POST(アプリ側の HTTP ハンドラ経由)
              Stripe──┘
```

---

## 4. State Machine

```
   idle ──requestIntent()──► processing ──► collecting (Elements mounted, user entering)
    ▲                        (作成中)            │
    │                                            └── submit() ──► processing (confirm 中)
    │                                                 ▲              │
    │                                                 │              ├──► succeeded
    │                                                 │              ├──► requires_action ──► (webhook / resume)
    │                                                 │              ├──► processing (webhook 待ち)
    │                                                 └── submit() ──┴──► failed
    │
    └────────── reset() / abort(): どの状態からでも
```

**遷移の決まり**:

- **`succeeded` は、その intent の終わりの状態である。** confirm の報告、provider への照会、webhook のどれかで `succeeded` になったら、その後に届いたどの報告、照会の結果、webhook でも変わらない。変わるのは `reset()`、`cancelIntent` の成功、新しい `requestIntent` / `resumeIntent` だけである。支払い済みの intent をもう一度 confirm すると Stripe.js はエラーを返し、応答の失われた confirm は webhook の後に `failed` と報告される。どちらも、支払った利用者に失敗と見せてはならない(MUST)。
- **拒否の後は、同じ intent で `submit()` し直せる。** `reset()` は要らない。フォームも残っている。
- **`submit()` は、カードの拒否では正常に終わる。** 結果は `status` と `error` で見る。reject するのは、confirm が例外を投げて支払いが成立も進行もしていないとき、フォームが無いとき、Core につながっていないとき、フォームの準備を待つ間に `reset()` などで取り消されたとき(`code: "submit_superseded"`)である。`succeeded` のときの `submit()` は何もしない。
- **confirm の答えが失われたことを、失敗とみなさない**(MUST)。確かな拒否は、Stripe.js のエラーが `card_error` / `validation_error` / `invalid_request_error` であるか、エラーに付いた intent が `requires_payment_method` / `canceled` のときだけである。接続のエラー、Stripe 側の障害、「いまはできない」を表す code(下の `STRIPE_TRANSIENT_CODES`)、型の分からない例外では、カードは請求されたかもしれない。このとき Shell は `outcome: "unknown"` を報告し、Core が Stripe に照会して、成立か進行中ならそれを、そうでなければ `failed` を見せる(§8.1)。`failed` を見せた後も、要素はその支払いを覚えておく(§5.4)。
- **intent の作成に失敗したら `idle` に戻る。** `failed` は confirm の失敗と、取り消された・支払い方法が無効になった intent だけを表す。`failed` のときは必ず `error` がある(Stripe が理由を返さなければ `{ message: "Payment failed." }`)。

### status の union

```ts
type StripeStatus =
  | "idle"            // 初期・reset 後
  | "collecting"      // Elements が mount 済、ユーザーが入力中
  | "processing"      // intent の作成中 / confirm の呼び出し中 / webhook 待ち
  | "requires_action" // 3DS や店頭払いなど、利用者の追加の行動を待っている
  | "succeeded"       // PaymentIntent が succeeded / SetupIntent が succeeded
  | "failed";         // Stripe から失敗が返った、または client-side error
```

### Stripe 側 status との対応

Stripe の PaymentIntent/SetupIntent ネイティブ status から `StripeStatus` へのマッピング:

| Stripe status | StripeStatus | 備考 |
|---|---|---|
| `succeeded` | `succeeded` | チャージ確定 |
| `requires_capture` | `succeeded` | **manual-capture flow** (`capture_method: "manual"`)。charge は authorized + hold 済で、ユーザー側の UX 完了。キャプチャは merchant 側で `paymentIntents.capture()` を別途呼ぶ。browser 観察面は "payment complete" 相当 |
| `requires_action` | `requires_action` | 3DS 等 |
| `requires_confirmation` | `requires_action` | retrieve と confirm の結果の両方で同じ。Bank debit 系で稀に発生 |
| `processing` | `processing` | 非同期決済 (bank debit 等) の中間 |
| `requires_payment_method` | `failed` | 直前の attempt が decline 等で失敗し PM 再入力要 |
| `canceled` | `failed` | `last_payment_error` があれば error に反映。なければ `"Payment failed."` |
| 上記以外(文字列でない値を含む) | **unchanged**(confirm の結果なら `processing`) | `stripe-checkout:unknown-status` を dispatch し status は現状維持 (webhook 権威)。retrieve の `status` が文字列でなければ、その値は detail に載せず `status: ""` とし、`reason` に値の型名だけを書く(§7.4) |

confirm の結果が上記以外だったときは、支払いが進んでいるかもしれないので、Shell は `processing` を報告して webhook を待つ。

**webhook からの反映**: Core が観測状態に反映するのは、今の intent と id が一致する event のうち、`payment_intent.*` / `setup_intent.*` の `succeeded`、`payment_failed`(`setup_failed`)、`requires_action`、`processing`、`canceled` と、`status` が `requires_capture` の `payment_intent.amount_capturable_updated` だけである。ほかの intent の event と、`charge.*` などほかの種類の event は、登録された handler には渡るが、観測状態は変えない。`payment_failed` / `setup_failed` は、ブラウザが confirm を呼んでいる間は反映しない。前の試みのものか、ブラウザがこのすぐ後に報告するものだからである。照会の答えを待つ間に届いた webhook と報告は、その答えより新しいものとして扱う(答えが成立だったときを除く)。

**manual capture の後**: `requires_capture` を `succeeded` とするのは、利用者の手続きが終わったことを表すためである。その後に merchant が与信を取り消しても、期限が切れても、一部だけ capture しても、`status` と `amount` は変わらない。必要なアプリは `registerWebhookHandler` で自分で受ける。

### loading は別軸

`loading: boolean` は **何らかの非同期操作が進行中** であることを示し、`status` とは直交する(s3-uploader の `loading` / `uploading` 分離と同じ)。具体的には次のいずれかで `true` となる(どれも Core の操作である):

- `requestIntent` / `resumeIntent` の provider 呼び出し中、confirm の呼び出し中、`processing` のまま webhook を待っている間

UI を `loading` に直結すると、サーバーサイドの intent 作成や 3DS 復帰中もスピナが立つ。ブラウザ側の Stripe.js の読み込みと Elements の mount は `loading` に含まれない。それを待つには `stripe-checkout:element-ready` を、読み込めなかったことを知るには `error` を使うこと(§7.4)。

### requires_action の扱い

3DS challenge は Stripe が `return_url` への redirect として処理する。redirect するかどうかは Stripe.js が決め、Shell には事前に知らされない。そのため `status` は `processing` のままページを離れる(webhook の `requires_action` が先に届けば `requires_action` になる)。戻ってきたページでは:

1. URL のクエリから intent id **と** Stripe 発行の `client_secret` の**両方**を読む(Stripe は redirect URL に必ず両方を載せる):
   - `payment_intent=pi_xxx` + `payment_intent_client_secret=pi_xxx_secret_yyy`
   - または `setup_intent=seti_xxx` + `setup_intent_client_secret=seti_xxx_secret_yyy`
  - id と `client_secret` の片方しか無い URL は、redirect の戻りとみなさない。resume はせず、auto-prepare は通常どおり走る
  - 万一 malformed URL で両方の tuple が同時に存在する場合、Shell は決定的に payment tuple を優先する
  - 同じパラメータが 2 回以上現れる URL では、resume も prepare もしない。`error` に `code: "redirect_url_ambiguous"` を立てる
  - 1 つのページに `<stripe-checkout>` を 2 つ以上置くと、どれもこの URL を読んで同じ支払いを復元する。`return_url` のページには 1 つだけ置く
2. `StripeCore.resumeIntent(intentId, mode, clientSecret)` RPC を呼ぶ。
3. Core は server-side で `provider.retrieveIntent` を叩き、**retrieve された intent の `client_secret` と Shell から渡された `clientSecret` が一致すること**を検証する(default-secure、常時有効)。
4. 追加で `registerResumeAuthorizer` が登録されていればそれを呼び、`true` 以外なら reject(defense-in-depth、任意)。
5. 全認可を通過したら `_activeIntent` を再構築し observable state を fold する。認可を待つ間にその intent の webhook が届いていたら、もう一度 retrieve してから fold する(まだ active でない intent の webhook は反映できず、再送は dedup で消えるため)。

resume の結果が `failed` や `requires_action` のとき、フォームは自動では出ない。もう一度支払わせるなら、アプリが `reset()` と `prepare()` を呼ぶ。resume が一時的な理由で失敗したとき(下の分類)は、`prepare()` が新しい intent を作らずにもう一度 resume する。`reset()` の後でも同じである。結果を見た listener がその場で `reset()` や `prepare()` を呼んでも、同じ URL をもう一度 resume することはない。

**Authorization model**: resume での所有権証明は Stripe が `return_url` に載せる `client_secret` の知識。これは Stripe 自身が `stripe.retrievePaymentIntent(clientSecret)` で使っているモデルと同じ。Bare intent id だけ(secret なし)で resume を通す経路は存在しない。

**clientSecret の扱い(非露出 invariant との整合)**: resume RPC の引数として一度だけ wire を通るが、Core は受け取り比較のみを行い保存しない。observable state・`CustomEvent.detail`・attribute・`data-wcs` には一切出ない(SPEC §5.2)。

**Authorizer が必要なケース**: clientSecret 検証で「この intent を正規に保有していること」は担保できるが、intent と authenticated user の結びつき(メタデータに `userId` を入れて `ctx.sub` と照合するなど)はアプリのドメインロジック。`registerResumeAuthorizer` は任意だが、マルチテナント・管理画面など「clientSecret 漏洩時の被害を最小化したい」ケースでは登録推奨。

**Authorizer の denial 契約**: authorizer が `true` 以外を返した場合(`undefined`、`"false"`、`{ allowed: false }` なども)も、例外を throw した場合も、resume は拒否される。`_activeIntent` は触らず `status = "idle"` に戻る。違いは `code` だけである:
- `true` 以外を返したとき、`error` と、呼び出し側(`resumeIntent` の caller)が catch する Error の `code` は `resume_not_authorized`(決定的。下の分類)。
- throw したとき、`code` は無い(一時的)。ACL の DB が落ちているなど、authorizer は何も決めていない。これを決定的とすると、成立しているかもしれない支払いの URL を捨て、新しいフォームを出してしまう。message は固定で、`"[@csbc-dev/stripe] the resume authorizer failed; the resume was not authorized."` である。

raw な authorizer 例外(ACL lookup 失敗、DB エラー、stack trace など)は **wire には乗らない**。代わりに Core の target に `stripe-checkout:authorizer-error` が dispatch され、`detail: { error, intentId, mode }` を運ぶ。operator はサーバー側でこの event を subscribe してログに流せばよい(`stripe-checkout:webhook-warning` と同じ観測点モデル)。

**resume 失敗の分類(redirect URL を消費するか残すか)**: resume が reject したとき、Shell は失敗を「決定的」か「一時的」かに分類して redirect URL の扱いを決める。規則は local / remote で同一で、**Core の回答が Stripe error-code taxonomy(`STRIPE_ERROR_CODE_RE`: 小文字・`_`・`.`、96 文字以内)に合う `code` を持ち、それが「いまはできない」を表す code でないこと**だけで決まる。「いまはできない」を表す code は `rate_limit`、`lock_timeout`、`api_key_expired`、`platform_api_key_expired` である(`STRIPE_TRANSIENT_CODES`。Stripe は [429 の再試行](https://docs.stripe.com/rate-limits)を勧めており、期限の切れた API key は運用者が直せば通る):

- **決定的**(`code` あり)— `resume_client_secret_mismatch` / `resume_not_authorized`、Stripe API の application-level reject(`resource_missing` 等)。同じ URL で再試行しても同じ拒否になるので、Shell は redirect パラメータ(`payment_intent` / `payment_intent_client_secret` / `setup_intent` / `setup_intent_client_secret` / `redirect_status`)を `history.replaceState` で取り除き、同じ要素での再 resume も止める(reload のたびに resume が繰り返される無限ループの防止)。成功時も同じ扱い。
- **一時的**(それ以外)— 「いまはできない」を表す Stripe の code、`code` の無い Core 側の失敗(provider が Stripe に届かない `StripeConnectionError`・ネットワーク例外、provider の `retrieveIntent` が intent view を返さない(object でない値で resolve する)、generation の supersede、Core の validation throw)と、Core まで届かなかった失敗(cmd 送信失敗、切断、応答の期限切れ(§8)、remote 層が合成する大文字の `WC_BINDABLE_*` code)。URL を残し、次の契機(`prepare()`・再接続・再マウント・reload・`publishable-key` の変更)で resume を再試行できるようにする。3DS 自体は Stripe 側で完了している可能性があり、ここで URL を捨てると intent の終局状態を fold し直す手段が無くなって、同じカートに新しい intent を auto-prepare してしまう(二重課金の露出)。

| 失敗 | local: throw の `code` | remote: reject の `code` | remote: 送信後に Core が publish した `error` | 分類 / URL |
|---|---|---|---|---|
| 成功 | — | — | — | 消費 |
| clientSecret 不一致(provider の `clientSecret` が欠落・文字列でない場合を含む) | `resume_client_secret_mismatch` | 同じ | 同じ code | 決定的 / 消費 |
| authorizer 拒否(`true` 以外) | `resume_not_authorized` | 同じ | 同じ code | 決定的 / 消費 |
| authorizer が throw | なし | なし | code 無しの `error` | 一時的 / 保持 |
| Stripe API の reject(`resource_missing` 等) | taxonomy code | 同じ | 同じ code | 決定的 / 消費 |
| Stripe の「いまはできない」(`rate_limit` 等) | その code | 同じ | 同じ code | 一時的 / 保持 |
| code 付きの失敗だが Core は publish しない(supersede) | taxonomy code | 同じ | なし | 決定的 / 消費 |
| provider が Stripe に届かない(code 無し) | なし | なし | code 無しの `error` | 一時的 / 保持 |
| provider の `retrieveIntent` が object でない値(`null` 等)を返す | なし | なし | code 無しの `error` | 一時的 / 保持 |
| code 無しで Core も publish しない(supersede、途中の dispose、disposed Core 等)。Core は resolve せず、必ず reject する | なし | なし | なし | 一時的 / 保持 |
| Core まで届かない(送信失敗・切断・producer 側の reject・未決の呼び出し数の上限) | — | なし、`WC_BINDABLE_*` または `WCB_REMOTE_PENDING_LIMIT` / `WCB_REMOTE_SHELL_PENDING_LIMIT` | なし(remote 層の code の reject では窓の publish を見ない) | 一時的 / 保持 |

**retrieve 結果の形**: Core は `retrieveIntent` の結果のメンバーを読む前に、それが object(`null` でも配列でもない)であることを確かめる。object でなければ provider は intent について何も答えていないので、所有権検証も authorizer も実行できず、Core は決定に至っていない。Core は固定メッセージ `"[@csbc-dev/stripe] provider.retrieveIntent did not return an intent view object."` の `error` を `code` 無しで publish して同じものを throw し、`status = "idle"` / `loading = false` に戻す(上表のとおり一時的。provider の値は message に含めない)。object であっても `clientSecret` が文字列でなければ「provider が値を入れていない」と同じ扱いで、定数時間比較を省かずに通したうえで `resume_client_secret_mismatch`(決定的)になる。

remote では reject の `code`(`@wc-bindable/remote` ≥ 0.10 で throw envelope に載る)に加え、**その resume の RPC を送った時点以降に、同じ接続で** Core が publish した `error`(`update`)の `code` も見る(throw に `code` を載せない 0.10 未満の producer への backstop。Core はどちらにも同じサニタイズ済み `code` を載せる)。この「送信時点の窓」は resume だけのものではなく、Shell が失敗を報告するすべての RPC に共通の規則である(§8「RPC の失敗の報告」)。このとき数えるのは non-null の `update` だけで、次は数えない:

- **初期 `sync` の値と、それより前に届いた `update`**。proxy は `sync` 応答を適用し終えるまで `sync` 要求以外を送らないので、これらはこの接続から送ったどの RPC よりも前の Core 状態である。post-redirect のページ読み込みでは resume は `_connectRemote` の直後、`sync` 応答が届く前に発行され、窓もその時点で取られる。proxy はその呼び出しを保留して `sync` 応答の適用後に送る(`@wc-bindable/remote` 0.11 から既定、0.13 からはこの動作のみ)ので、窓を取った後に `sync` の値が届く。Shell は client transport を薄く包んで、`sync` 応答の処理中に届いた値(snapshot と、proxy がその適用中に保留した `update`)を識別し、数えない。proxy は保留していた呼び出しを同じ `sync` 応答の処理の中で送るので、この区間は最初の送信の時点で(保留が無ければ処理の終わりに)閉じなければならない(MUST)。同期的に配送する transport では、保留されていた呼び出しに対する Core の publish が処理の終わる前に届き、それを snapshot と見なすと Shell が同じ失敗を重ねて報告する。`sync` 応答より前に届いた `update` は proxy が破棄するので(remote 0.12 以降)、`bind()` には届かない。
- RPC 送信前から残っていた `error`、および `null`(各コマンド冒頭の `_setError(null)` はエラー報告ではない)。
- 別の接続で publish されたもの(切断・再接続をまたぐ窓は無効)。
- reject 自体が remote 層の失敗(`WC_BINDABLE_REMOTE_THROW` 以外の `WC_BINDABLE_*`、および未決の呼び出し数の上限で断られたときの `WCB_REMOTE_PENDING_LIMIT` / `WCB_REMOTE_SHELL_PENDING_LIMIT`)のときの、窓の中の publish。Core は resume を実行していないので、それは別の呼び出しの publish である。

remote の `el.error` も同じ窓で決める(§8 の規則 1 / 2): 送信後に Core が publish した `error` があればそれ(`declineCode` / `type` を含む完全形。ミラーが表示済み)、無ければ reject 自体をサニタイズしたもの。初期 `sync` が運んだ古い `error` や送信前に publish された `error` が、今回の失敗の代わりに表示されることはない。

---

## 5. wcBindable Surface

### 5.1 Observable properties

| name | type | 説明 |
|---|---|---|
| `status` | `StripeStatus` | §4 の状態 |
| `loading` | `boolean` | Core / Shell の非同期操作進行中(§4.loading 参照) |
| `amount` | `{ value: number; currency: string } \| null` | サーバーで確定した最終金額(payment モード時のみ。setup モードでは常に `null`)。作成か resume のときの値で、後の capture や返金には追従しない |
| `paymentMethod` | `{ id: string; brand: string; last4: string } \| null` | 成功後のみ。`succeeded` より少し遅れて入ることがある(§6.4)。カード以外の支払い方法では `null` のまま。card number / CVC / exp は**絶対に含めない** |
| `intentId` | `string \| null` | PaymentIntent / SetupIntent の id |
| `error` | `StripeError \| null` | 失敗時のサニタイズ済みエラー |

### 5.2 Observable surface に出さないもの(非露出 invariant)

- **`clientSecret`** — Shell の `#private` field のみで保持。`bind()` / `data-wcs` にも、要素のどのプロパティや属性、イベントにも出さない。理由: 単一 intent の confirmation トークンであり、露出しても致命ではないが、露出しないことで誤った再送やログ混入を防ぐ。同じページで動く悪意のあるスクリプト(XSS)への防御ではない。そのスクリプトは Stripe.js の呼び出しや WebSocket を横取りできる。debug が必要な場合は開発時のみ console にダンプする開発者の責任とする(本体には debug フラグを設けない)。
- **`publishableKey`** — 静的 config(attribute / property で入る)であり observable の意味が無いため含めない。
- **`stripe` / `elements` インスタンス** — 公開しない。要素の `_` で始まる欄は内部の実装であり、アプリが触れると Case C の前提(iframe 隔離 + Core control)が崩れる。
- **サーバー側の秘密情報(`STRIPE_SECRET_KEY`, webhook signing secret)** — Core の constructor に渡された後、getter / toString も生やさない。

### 5.3 Inputs(attribute / property)

| name | attribute | 説明 |
|---|---|---|
| `mode` | `mode` | `"payment"` \| `"setup"` |
| `amountValue` | `amount-value` | payment モード時のヒント(サーバーが最終決定)。最小通貨単位(JPY なら円、USD ならセント)。負の値と、数値に解釈できない値は、無いものとして扱う |
| `amountCurrency` | `amount-currency` | 同上 |
| `customerId` | `customer-id` | Stripe Customer に紐付ける場合のヒント。どちらの mode でも `IntentBuilder` に渡る |
| `appearance` | (property only) | Stripe Elements Appearance API の JSON |
| `publishableKey` | `publishable-key` | `pk_live_...` or `pk_test_...` |
| `returnUrl` | `return-url` | 3DS redirect 後の戻り先 URL |

**wcBindable.inputs との差異について**: 上表 7 項目のうち、`wcBindable.inputs`(`src/core/wcBindable.ts`)には `mode` / `amountValue` / `amountCurrency` / `customerId` の 4 つのみが登録される。これは **Core の観測可能入力**(= Remote 経由で Shell↔Core 間を双方向同期する値)だけを wcBindable protocol に乗せるという意図的な設計であり、残り 3 項目は Shell ローカルな Stripe.js 設定だから除外している:

- `appearance` — Stripe Elements の UI テーマ設定。Core はこの値を一切読まない (iframe 内で Stripe.js が直接消費する)。Remote 経由で送っても Core の挙動に影響しないため、input に載せない。
- `publishableKey` — ブラウザ側の Stripe.js インスタンスを構築するためのキー。Core は `STRIPE_SECRET_KEY` しか使わない(Shell と対になる別経路)。Remote モードでも Shell は自前で Stripe.js を起動するため、Core に送る意味がない。
- `returnUrl` — 3DS redirect の戻り先 URL。Shell の `submit()` が `stripe.confirmPayment({ confirmParams: { return_url } })` に渡すだけで、Core 側には到達しない。

したがって `wcBindable.inputs` と本セクションの表が不一致なのは仕様通りであり、Shell 側ローカル設定は `Stripe.observedAttributes` で attribute 変化を監視しつつ、Core への入力同期は行わない。

### 5.4 Commands(Shell が外部公開)

| name | 説明 |
|---|---|
| `prepare()` | Core に `requestIntent` → clientSecret 取得 → Elements を DOM に mount。idempotent。最初のフォームは auto-prepare が出すので呼ばなくてよい。`reset()` / `abort()` の後と、3DS から戻った後は、アプリが呼ぶ。決着のついていない支払いがあれば、先にそれを確かめる(下の「決着のついていない支払い」) |
| `submit()` | Elements に対して `confirmPayment` / `confirmSetup` を呼ぶ。未 prepare 時は内部で prepare を走らせる。`succeeded` なら何もしない |
| `reset()` | idle に戻し、Elements を unmount。サーバー intent はそのまま(cancel しない)。**自動では prepare し直さない** |
| `abort()` | サーバー RPC で PaymentIntent.cancel + Elements unmount + Core を idle に。支払いが成立していて Stripe が取り消しを断ったときは、idle にせず、その結果(`succeeded` など)を見せる。決着の分からない支払いを覚えていれば(`reset()` の後など)、それを Core に復元してから取り消す |

Shell 内部の Core RPC(`requestIntent`, `reportConfirmation`, `cancelIntent`, `resumeIntent`)は**外部非公開**。`s3-uploader` が `upload()` / `abort()` だけを Shell 層で forward する設計と同型。

`reset()` と、要素を DOM から外すことは、進行中の `prepare()` と `submit()` を手放す。次の `prepare()` / `submit()` は、前の呼び出しが終わっていなくても新しく始まる(MUST)。前の呼び出しは要素に触れない。作成の途中だった intent は、できたところで取り消す(`reset()` より前にできていた intent は、`reset()` の決まりどおりそのまま残る。誰も確定していないので請求は起きない)。`abort()` は、取り消す intent を知るために、進行中の prepare を待ってから取り消す。待つ間に `reset()` や付け直しがあれば、後から始まったものには触れない。支払いを取り消している間の `prepare()` は、それが済むのを待って新しいフォームを出す。

#### 決着のついていない支払い

confirm を呼んだ後に WebSocket が切れたり、confirm の答えが失われたりすると、カードは請求されたのに、サーバーもアプリもそれを知らないことがある。そこで新しいフォームを出すと、利用者は二重に支払う。これを防ぐため、Shell は確定に出した支払い(confirm を呼んだ intent と、3DS の戻りの URL が示す intent)を、id、mode、`clientSecret` とともに要素の中に覚えておく。覚えている間は、要素は新しい intent を作らない(MUST)。

その支払いがいま表示されていなければ、次に Core とつながったとき、または `prepare()` が呼ばれたときに、3DS の復帰と同じ `resumeIntent`(所有権の検証も同じ。§4)で確かめる。表示されている間は、`prepare()` は何もしない。

| 結果 | 要素の動き |
|---|---|
| `succeeded` / `processing` / `requires_action` | そのまま見せる。フォームも新しい intent も出さない |
| `failed` | 古い intent を `cancelIntent` で取り消し、**取り消せたときだけ**新しい intent を作ってフォームを出す。取り消しを断られたら、その間に成立したかもしれないので、もう一度確かめて見せる。この間の `failed` は失敗として通知しない |
| `failed` だが、このページの confirm がまだ動いている | 取り消さず、`processing` を見せて confirm の答えを待つ。取り消しは confirm の後に処理されるので、いま送ると、利用者が行ったばかりの与信や店頭払いを取り消してしまう |
| Stripe にその intent が無い(`resource_missing`) | `error` を見せて忘れる。次の `prepare()` は新しい intent を作る |
| それ以外の resume の失敗 | `error` を見せ、覚えておく。次の接続か `prepare()` でもう一度確かめる。authorizer の拒否(`resume_not_authorized`)も含む。それは「見せられない」という答えであって、「請求されていない」という答えではない。ただし 3DS の戻りの URL が示す intent は、本人のものとまだ確かめていないので、§4 の「決定的」な失敗で URL と一緒に忘れる |

忘れてよいのは次の場合だけである(MUST)。`failed` などのイベントでも、`publishable-key` の変更でも忘れない。

1. Stripe が確かに断った(§4 の「確かな拒否」)。ただし、同じ intent の前の confirm の答えが失われていたら、入力の不備や要求のエラーは今回の試みの答えでしかないので、intent の status が分かるまで忘れない。
2. 取り消しが成功した。または、Stripe にその intent が無い。
3. `succeeded` か `requires_action`(このページが動かしている 3DS を除く)を見せた後に、`reset()` が呼ばれた。アプリは、支払いが済んだか利用者の手に渡ったと知ったうえで、次の支払いに進んでいる。

`processing` を見せていても忘れない。confirm を呼んでいる間も、Stripe が処理している間(口座振替など)も `processing` なので、アプリには見分けがつかない。そのときの `reset()` と `prepare()` は、Stripe が処理している支払いならもう一度見せ、確定の途中なら下のとおり取り消す。進行中の支払いとは別の支払いを同じページで始めるには、新しい要素を置く。

**確定の途中の `reset()` と `prepare()`**: アプリが「やり直す」と言っているので、confirm の答えを待たずに取り消し、取り消せたら新しいフォームを出す。断られたら、その支払いを見せる。自動の capture では、取り消せれば請求は起きず、請求が済んでいれば Stripe が取り消しを断る。manual capture では、行われたばかりの与信が取り消されることがある(請求は起きない)。

**遅れて届いた confirm の答え**: 要素がその支払いを見せている(付け直した後や、取り消しを断られた後)なら、Core にもう一度確かめて表示を改める。失敗に変わったら `failed` と `error` を通知し、次の `prepare()` が新しいフォームを出す。`reset()` で表示を消した後なら画面には出さず、確かな拒否でなければ `Stripe.setLogger` の logger に流す(phase `late-confirmation`)。

記憶は要素のインスタンスにあり、ページの再読み込みや別のインスタンスには引き継がれない。サーバー側でも、支払い済みのカートに intent を作らないこと(§9.3)。

#### auto-prepare のライフサイクル

`<stripe-checkout publishable-key="..." mode="payment">` だけで prepare が自動発火する。発火条件は以下がすべて揃ったとき:

- `isConnected` が true
- `publishable-key` 属性が設定済み
- 動く Core(local `attachLocalCore` か remote proxy)が紐付き済み
- Elements が未 mount かつ prepare が未 in-flight
- URL が redirect の戻りでない(id と `client_secret` の両方がそろっていれば `resumeIntent` が優先。§4)
- 確定に出した支払いを覚えていない(覚えていれば、結果が表示されていないときだけ、それを確かめる)

これらは `connectedCallback` / `attachLocalCore` / `_connectRemote` と、`publishable-key` の変更の各フックから `_maybeAutoPrepare()` で冪等に試みられる。順序依存なく、最後にプレ条件が揃った時点で一度だけ発火する。失敗しても自分ではやり直さない(`error` に理由が入る)。`reset()` / `abort()` の後も発火しない。

---

## 6. Core API(Server)

### 6.1 Types

```ts
interface PaymentIntentOptions {
  amount: number; // 最小通貨単位の正の整数
  currency: string;
  customer?: string;
  metadata?: Record<string, string>;
  setup_future_usage?: "off_session" | "on_session";
  // ... common subset (typed)
  [key: string]: unknown; // additional Stripe create params are pass-through
}

interface SetupIntentOptions {
  customer?: string;
  metadata?: Record<string, string>;
  usage?: "on_session" | "off_session";
  [key: string]: unknown; // additional Stripe create params are pass-through
}

interface IntentRequest {
  mode: "payment" | "setup";
  hint: {
    amountValue?: number;
    amountCurrency?: string;
    customerId?: string;
  };
}

interface IntentCreationResult {
  intentId: string;
  clientSecret: string;
  mode: "payment" | "setup";
  amount?: { value: number; currency: string };  // payment モード時のみ
}

interface IStripeProvider {
  createPaymentIntent(opts: PaymentIntentOptions): Promise<IntentCreationResult>;
  createSetupIntent(opts: SetupIntentOptions): Promise<IntentCreationResult>;
  retrieveIntent(mode: "payment" | "setup", id: string): Promise<StripeIntentView>;
  cancelPaymentIntent(id: string): Promise<void>;
  cancelSetupIntent?(id: string): Promise<void>;
  // rawBody は Buffer / Uint8Array / string のいずれか。Express の
  // `express.raw()` が返す Buffer も、生文字列を渡す手書き router も
  // 両方サポートする。HMAC は渡されたバイト列そのものに対して計算する。
  verifyWebhook(
    rawBody: string | Buffer | Uint8Array,
    signatureHeader: string,
    secret: string,
  ): StripeEvent;
}

// mode は必須で、req.mode と同じ値を返す
type IntentBuilderResult =
  | ({ mode: "payment" } & PaymentIntentOptions)
  | ({ mode: "setup" } & SetupIntentOptions);
type IntentBuilder = (req: IntentRequest, ctx: UserContext | undefined) => IntentBuilderResult | Promise<IntentBuilderResult>;
type WebhookHandler = (event: StripeEvent) => Promise<void> | void;

interface WebhookRegisterOptions {
  fatal?: boolean; // default: true
}
```

### 6.2 StripeCore

```ts
class StripeCore extends EventTarget {
  constructor(provider: IStripeProvider, opts: {
    webhookSecret?: string;        // 無ければ handleWebhook は reject する
    userContext?: UserContext;     // builder / authorizer の ctx。後から替えられない
    target?: EventTarget;          // イベントの送り先。既定は Core 自身
    cancelSetupIntents?: boolean;  // 既定 false(§8.1 cancelIntent)
    webhookDedupCapacity?: number; // 既定 1024
  });

  /**
   * amount / currency / metadata の最終決定点。必須登録。
   * 未登録のまま requestIntent が来た場合、Core は即座に throw し
   * Shell には error イベントが返る(誤設定の fail-loud)。
   * 2 回登録すると後のものだけが効く(registerResumeAuthorizer も同じ)。
   */
  registerIntentBuilder(build: IntentBuilder): () => void;

  /**
   * Stripe webhook event type → handler。
   * fatal: true (default) の hook が throw した場合、handleWebhook は reject し、
   * アプリの HTTP ルートは Stripe に 5xx を返すべき(Stripe が再送)。
   * fatal: false は audit / notification など副次的用途。
    *
    * Core は署名検証後の `event.id` に対して best-effort の in-memory dedup
    * window(1024件)を持つ。duplicate delivery は正常扱いで抑止されるが、
    * これは process-local で durable ではない(マルチプロセス/再起動を跨がない)。
    * handler 側は引き続き `event.id` をキーに冪等化すること。
    *
    * window に入るのは、空白以外の文字を 1 つ以上含む文字列の `event.id` だけで、
    * 届いた値のまま(trim せず)キーにする。空文字・空白だけの文字列・欠落・
    * 文字列でない値(数値・object・配列など)の `id` は dedup を素通りし、
    * 配送のたびに fold と handler が走り、window の枠も使わない。
    *
    * fatal handler が throw した場合は、当該 `event.id` を dedup window から
    * evict して re-throw する。これにより HTTP 5xx + Stripe retry で再配送可能。
    *
    * 最初の配送の fold か handler がまだ走っている間に同じ `event.id` が届いたら、
    * その配送は署名と形の検証を通ったあと最初の配送の結果を待ち、同じ結果で
    * resolve / reject する。fold も handler も走らせない(下の「処理中の重複」)。
   */
  registerWebhookHandler(type: string, handler: WebhookHandler, opts?: WebhookRegisterOptions): () => void;

  /**
   * 3DS redirect 復帰時に呼ばれる。Shell が URL の intent id と Stripe
   * 発行の client_secret を渡し、Core は provider.retrieveIntent で
   * authoritative な状態を取り、retrieve 結果の client_secret と引数の
   * clientSecret を照合してから `_activeIntent` を再構築する。不一致なら
   * `resume_client_secret_mismatch` で reject。
   */
  resumeIntent(intentId: string, mode: StripeMode, clientSecret: string): Promise<void>;

  /**
   * オプション。clientSecret 検証後、`_activeIntent` 再構築前に呼ばれる
   * defense-in-depth フック。false を返すと `resume_not_authorized` で
   * reject。マルチテナント環境での intent 所有者検証に使う。
   */
  registerResumeAuthorizer(authorizer: ResumeAuthorizer): () => void;

  /**
   * アプリの HTTP ルートから呼ぶ。
   * rawBody は Buffer/string(body-parser の前段で保全されたもの)。
   * signatureHeader は `stripe-signature` ヘッダの値。
  * 署名検証 → event の形の検証 → dedup → status fold → 登録済み handler 実行。
  * resolve / reject するのは handler(fatal / non-fatal とも)を実行し終えた後で、
  * HTTP ルートはその結果で応答する(下の「処理してから応答する設計」)。
  * handler は登録順に 1 つずつ走る。fatal handler が throw したらそこで止まり、
  * 後ろの handler は走らない(再送のときに最初から走る)。
  * 同じ id の配送が処理中なら、dedup の段で最初の配送の結果を待ち、同じ結果で終わる。
  * fold か handler を await している間に dispose() されたら、残りの handler を走らせずに
  * dispose 済みのエラーで reject する(下の「処理の途中の dispose」)。
   */
  handleWebhook(rawBody: string | Buffer | Uint8Array, signatureHeader: string): Promise<void>;
}
```

**Core は 1 接続に 1 つ**: `StripeCore` は 1 人の利用者の 1 つの支払いを表す。`status`、`amount`、`paymentMethod`(カードの brand / last4)、active な intent はインスタンスの状態であり、つながっているすべてのブラウザに配られる。`userContext` も 1 つしか持てない。複数の利用者で 1 つの Core を共有してはならない(MUST NOT)。共有すると、他人の支払いの状態とカードの下 4 桁が見え、後から来た利用者の intent が前の利用者の支払いを置き換える。WebSocket の接続ごとに作り、閉じたら `dispose()` する。

**webhook を受ける Core**: 利用者は支払った直後にタブを閉じることがある。そのとき `payment_intent.succeeded` が届いても、接続ごとの Core はもう無い。注文の確定などの handler は、接続とは別に、プロセスと同じ寿命の Core を 1 つ作って登録する(MUST)。この Core は intent を作らず、ブラウザともつながない。HTTP ルートは次の順で呼ぶ:

1. 常駐の Core の `handleWebhook` を await し、その結果で応答する(下の表)。署名の検証も注文の確定もここで行う。
2. 成功したら、接続ごとの Core の `handleWebhook` に同じ body と署名を渡す。こちらには handler を登録しない。今の intent と一致する Core だけが画面の状態を変える。await せず、失敗はログに流す。応答には影響させない。

2 は表示だけのためなので、複数のプロセスで動かすなら、intent id から接続を持つプロセスへ配る。配らなければ画面は `processing` のままになるが、注文は 1 で確定する。接続ごとの Core だけで webhook を受ける構成は、誰もつながっていないときに event を失う。1 つの event を複数の Core に渡すと、それぞれの Core が自分に登録された handler を走らせる(dedup window は Core ごと)。

**`verifyWebhook` の戻り値の形**: Core は署名検証の後、event のどのメンバーを読むよりも前に、provider が返した値の形を確かめる(retrieve の結果に対する検査と同じ方針。§4)。条件は、object(`null` でも配列でもない)であること、`type` が空でない文字列であること、`data` と `data.object` が object であること。満たさなければ、固定メッセージ `"[@csbc-dev/stripe] provider.verifyWebhook did not return a valid event: <理由>."` で reject する。理由には欄の名前と値の型名(`null` / `number` / `array` / `empty string` など)だけを書き、値は含めない。署名検証の失敗と同じく何も変えない: observable state、Core の target へのイベント、handler、dedup window のどれにも触れないので、provider を直した後に同じ event id が再び届けば(Stripe の再送、ダッシュボードからの再送)通常どおり処理される。`id` は検査しない(空白以外の文字を含む文字列でない `id` は dedup を通らないだけ、という従来の契約。上の `registerWebhookHandler` の項)。独自 `IStripeProvider` の `verifyWebhook` はこの形を返すこと。

**HTTP ルートの応答コードと Stripe の再送**: Stripe は 2xx 以外の応答(3xx / 4xx / 5xx、タイムアウト、接続失敗)をすべて配送失敗とみなし、live モードでは指数バックオフで最大 3 日間、sandbox では数時間のうちに 3 回再送する。4xx を返しても再送は止まらず、再送を止めるのは 2xx だけである([Automatic retries](https://docs.stripe.com/webhooks#automatic-retries)、[Respond to automatic retries](https://docs.stripe.com/events/manage-webhook-endpoints#process-undelivered-events))。したがって応答コードは再送するかどうかを選ぶ手段ではなく、エンドポイントの Event deliveries タブとログに出る診断である。アプリの HTTP ルートは次のように返す(README のルート例):

| `handleWebhook` の結果 | 応答 | 理由 |
|---|---|---|
| resolve(dedup で抑止された重複、最初の配送が成功した処理中の重複を含む) | 200 | 配送完了。Stripe の再送が止まる |
| `stripe-signature` ヘッダが無い、または署名検証の失敗(`StripeSignatureVerificationError`) | 400 | Stripe の例と同じ。偽造は Stripe の配送ではないので再送されない。本物の配送なら signing secret か raw body の誤りで、Stripe が再送を続けるので、直せば通る |
| それ以外の reject(fatal handler の throw、`[@csbc-dev/stripe]` で始まる入力・設定・provider の形の不正、dispose 済みの Core(処理の途中で dispose された配送を含む)。処理中の重複は最初の配送と同じエラー、最初の配送の結果が決まる前に dispose されたら dispose 済みのエラー) | 500 | サーバー側の失敗。Stripe が再送するので、原因を直せば同じ event が処理される |

署名検証の失敗と形の不正が observable state・handler・dedup window に触れないのは、この再送で同じ event id が届いたときに通常どおり処理するためである。失敗した配送に 2xx を返してはならない(event が ack され再送が終わる)。失敗が数日続くエンドポイントは Stripe に無効化されるので、500 はログに流して監視する。

**処理してから応答する設計(意図的)**: Stripe は、タイムアウトを起こしうる複雑な処理の前に 2xx をすばやく返すことを推奨し、受け取った event を非同期のキューで処理する構成を勧めている([Quickly return a 2xx response](https://docs.stripe.com/webhooks#acknowledge-events-immediately)、[Create a handler](https://docs.stripe.com/webhooks#webhook-endpoint-def)、[Handle events asynchronously](https://docs.stripe.com/webhooks#handle-events-asynchronously))。`handleWebhook` はこれに従わない。署名検証・形の検証・dedup・fold・登録済み handler の実行(fatal / non-fatal とも、登録順に 1 つずつ await。fatal の throw で止まる)を終えてから resolve / reject し、HTTP ルートはその結果で応答する(上の表)。この順序は意図したものである。succeeded の event で `paymentMethod` を補う `provider.retrieveIntent`(§6.4)は、表示のためだけのものなので、handler も応答もこれを待たない(MUST NOT)。

理由:

- **失敗を確実に Stripe の再送に乗せる。** fatal handler の失敗はそのまま 500 になり、Stripe が再送する(live モードで最大 3 日間)。先に 2xx を返すと、その時点で event は配送済みになり、後で handler が失敗しても Stripe は再送しない。応答コードが処理の結果を表すので、Event deliveries タブの `Failed` が「まだ処理できていない event」と一致する。
- **アプリにキューや再処理の仕組みを要求しない。** 再送を待つ行列は Stripe 側にある。失敗した event を保存して後から処理し直すジョブ、dead letter、その監視を、webhook の失敗のためにアプリが持たなくてよい。Core も永続化を持たない(dedup window はプロセス内のメモリだけ)。
- **dedup と組み合わせて at-least-once で収束する。** fatal handler が throw すると Core はその `event.id` を dedup window から外すので、再送は最初から処理される。成功した event の id は window に残るので、処理を終えた後に同じプロセスに届いた再送(タイムアウト後の再送、ダッシュボードからの再送)は fold も handler も走らせずに 200 で終わる。処理中に届いた再送は、最初の配送の結果を待って同じ応答になる(下の「処理中の重複」)。別のプロセスや再起動後に届いた再送は、handler 側の `event.id` による冪等化が吸収する。原因が Stripe の再送期間のうちに直れば、各 event の fatal handler は少なくとも 1 回成功し、重複した配送の副作用は dedup と冪等化で打ち消される。

**処理中の重複は最初の配送の結果を待つ**: 最初の配送の fold か handler がまだ走っている間に、同じ `event.id` の配送が同じプロセスに届くことがある(handler が遅く Stripe がタイムアウトとして再送したとき、ダッシュボードから再送したとき)。タイムアウトした配送は Stripe からは失敗に見えるので、Stripe が結果として受け取るのは再送への応答である。そのため再送への応答は最初の配送の結果を表さなければならない。この配送も署名検証と形の検証は通常どおり受け(失敗すればその場で reject する。上の表の 400 / 500)、通過したら最初の配送の結果を待って同じ結果で終わる。fold も handler も走らせない。

- 最初の配送が resolve したら、重複も resolve する(200)。`stripe-checkout:webhook-deduped` はこのとき重複ごとに 1 回出る。id は window に残るので、以後の重複はすぐに 200 で終わる。non-fatal handler の throw は配送の失敗ではないので、この場合に当たる。
- 最初の配送が reject したら(fatal handler の throw)、重複も同じエラーで reject する(500)。id は window から外れるので、どちらの配送も Stripe が再送し、次に届いた配送は最初から処理される。
- 最初の配送の結果が決まる前に Core が `dispose()` されたら、重複はすぐに dispose 済みのエラー(`[@csbc-dev/stripe] StripeCore has been disposed.`)で reject する(500)。最初の配送の handler が終わるのは待たない。最初の配送も、そのとき await していた fold か handler から戻ったところで同じエラーで reject するので(下の「処理の途中の dispose」)、どちらも 500 になる。dispose 済みの Core は event を処理したと保証できないので、そのとき走っていた handler がどう終わってもこの結果になる。結果が決まった後の `dispose()` は、重複の結果も変えない(最初の配送と同じ結果で終わる)。
- 同時に待つ重複がいくつあっても、すべて同じ結果で終わる。処理中の記録は、最初の配送の成功・失敗と `dispose()` のどれでも消える。
- dedup の対象外の id(空文字・空白だけ・欠落・文字列でない値)は待ち合わせない。同時に届いた配送はそれぞれ fold と handler を並列に走らせる(従来どおり)。
- handler の中から同じ event で `handleWebhook` を呼んで await してはならない。その呼び出しは handler 自身が終わるのを待つので、どちらも終わらない。
- 終わらない handler を Core は打ち切らない。最初の配送も、待っている重複も終わらない。外部の呼び出しには handler の中で期限を付ける。

**処理の途中の dispose**: 配送の fold か handler を await している間、または `stripe-checkout:webhook-warning` の listener の中で Core が `dispose()` されたら(handler 自身が呼んだときも、別の処理が呼んだときも)、その配送はその await や dispatch から戻ったところで残りの handler を走らせずに、dispose 済みのエラー(`[@csbc-dev/stripe] StripeCore has been disposed.`)で reject する(500)。Stripe が再送し、event は別の Core かプロセスで処理される。そのとき await していた handler 自身が失敗していた場合(fatal でも non-fatal でも)、その失敗は dispose 済みのエラーの `cause`(列挙されない、ES2022 の `new Error(message, { cause })` と同じ属性)に付き、ルートのログで追える。webhook のエラーは remote の wire を通らないので、`cause` がブラウザに届くことはない。resolve して 200 を返すと、走らなかった fatal handler の event が ack され、Stripe の再送が止まって失われる。

- **境界**: 結果が決まるのは、Core が最後の handler(handler が 1 つも登録されていなければ fold)の await から戻り、dispose されていないことを確かめた時点である。その前の `dispose()` は、await していた fold や handler がどう終わっても結果を dispose 済みのエラーにする。fatal handler が throw した場合も、返るのは handler のエラーではなく dispose 済みのエラーである(処理中の重複と同じエラーにそろえる)。最後の handler が処理を終えていても、Core がその await から戻る前に dispose されたら reject になる。このとき Stripe の再送で handler がもう一度走ることがあるが、handler 側の `event.id` による冪等化が吸収する(at-least-once)。結果が決まった後の `dispose()` は、配送の結果も、それを待つ重複の結果も変えない。
- **observable state とイベント**: fold は dispose を見つけると observable state を変えずに戻る(従来どおり)。dispose の後は `stripe-checkout:webhook-warning` も `stripe-checkout:webhook-deduped` も出さない(結果が決まった後に dispose された重複は resolve するが、`webhook-deduped` は出さない)。
- **dedup window**: reject した配送の id は window に残らない。`dispose()` が window 全体を消すので、fatal handler の throw で id を外すのと同じ状態になる。処理中の記録も消える。dispose 済みの Core は以後の配送を入口で同じエラーで reject するので、再送は別の Core かプロセスに届き、そこで最初から処理される。
- dedup の対象外の id(空文字・空白だけ・欠落・文字列でない値)の配送も同じように reject する。待ち合わせる重複がないだけである。
- webhook を受ける Core を止めるとき(tenant の削除、プロセスの停止)は、先にその Core へ新しい配送を回すのをやめ、処理中の `handleWebhook` が終わるのを待ってから `dispose()` すると、処理中の配送を 500 にせずに済む。待たずに dispose しても event は失われない(500 になり Stripe が再送する)。

代償:

- **応答時間が処理時間になる。** handler が遅いと Stripe は応答を待ちきれずにタイムアウトとし(Event deliveries の `(Timed out) ERR`)、配送失敗として再送する([Fix HTTP status codes](https://docs.stripe.com/webhooks#fix-http-status-codes))。handler が最後には成功していても、その配送は失敗の扱いである。Stripe が何秒待つかは、ここで引用したページには書かれていない。処理中の重複への応答も、最初の配送の処理が終わるまで待つ(上の「処理中の重複」)。そのため、まだ処理中の配送に当たった再送もタイムアウトしうる。最初の配送が終われば、次の再送は、成功していれば dedup ですぐに 200 で終わり、失敗していれば最初から処理される。
- **失敗が続くとエンドポイントが無効化される。** 数日にわたって応答しない、またはエラーを返し続けるエンドポイントについて、Stripe は配送をやめ、webhook の設定でそのエンドポイントを無効にする([Why is Stripe trying to reach my webhook endpoints?](https://support.stripe.com/questions/why-is-stripe-trying-to-reach-my-webhook-endpoints))。毎回タイムアウトする遅い handler もこれに当たる。無効になると、そのエンドポイントで受けていた他の種類の event も届かなくなる。

推奨:

- **handler は速く保つ。** fatal handler では、処理を引き受けたことを失われない場所に記録するだけにする。たとえば `event.id` を一意キーにして event をアプリのジョブキューや DB のテーブルに登録し、登録に失敗したら throw する(500 になり Stripe が再送する)。注文の確定、メール送信、外部 API の呼び出し、会計システムの更新といった重い処理は、そのキューの worker が行う。worker の失敗と再実行はアプリの責任になるが、event は受け取った時点で失われない場所にある。
- non-fatal handler も応答の前に await されるので、同じく速く保つ(監査ログや通知の送信そのものをキューに積む)。
- ルートの応答時間を計測し、500 と `Timed out` を監視する。

**2xx を先に返す構成にしたい場合**: ルートで `stripe-signature` ヘッダがあることだけを確かめて先に 200 を返し、同じリクエストの中で続けて `core.handleWebhook(rawBody, signature)` を呼ぶ(`await` せず、reject は `.catch` でログに流す)。この構成では次のことに注意する。

- Stripe は失敗した event を再送しない。fatal handler の失敗、署名検証の失敗、形の不正はすべて 200 で ack 済みなので、失敗の検出と再処理はアプリの責任になる(失敗した `event.id` を記録してダッシュボードか CLI から再送する、Events API で event を取り直してアプリ側で処理する、など)。Event deliveries タブの表示も処理の成否を表さなくなる。
- `handleWebhook` は受け取ってすぐに呼ぶ。raw body と署名ヘッダをキューに積んで後から呼ぶと、stripe-node の署名検証はタイムスタンプが許容幅(既定 5 分)を過ぎた配送を拒否する([Preventing replay attacks](https://docs.stripe.com/webhooks#replay-attacks))。処理を後に回したいなら、上の推奨どおり handler の中で検証済みの event をアプリ側に記録する。
- 応答と処理が切り離されるので、処理を待たずに次の配送を受け付け、同じ intent の webhook が並列に走りやすくなる。下の「順序の入れ替わり」に従う。

設計トレードオフ: Core は webhook を受けると handler 実行前に observable state を fold する。
そのため fatal handler が throw した場合でも UI は先に `succeeded` などを観測しうる一方、
HTTP ルートは 5xx を返して Stripe retry が走る。これは意図的な eventual consistency で、
UI の即時反映を優先しつつ、配送確定(ack)の最終判定は handler 側の永続化成功/失敗に委ねる。

**Fold の冪等性**: fatal handler が throw したとき、Core は該当 `event.id` を dedup window から**取り除き** Stripe の再送を受け入れる。再送時は fold が 2 度実行される — 従って fold は常に idempotent でなければならない。具体的には:

- `_setStatus(v)` / `_setLoading(v)` / `_setAmount(a)` / `_setPaymentMethod(pm)` / `_setError(err)` は同一値の 2 回目呼び出しで `dispatchEvent` を抑制する (setter 内 dedup)。
- 従って `payment_intent.succeeded` が 2 回配送されても、状態が既に `succeeded` ならイベント再発火はない。
- アプリ側 webhook handler は **別途** `event.id` + DB uniqueness でべき等化すること (SPEC §6.2 の原則)。

**順序の入れ替わり**: Stripe は event の順序を保証しない([Event ordering](https://docs.stripe.com/webhooks#event-ordering))。`succeeded` は intent の終わりの状態なので(§4)、後から届いた `processing` や `payment_failed` で戻ることはない。fold は途中で何も待たないので、並列に届いた配送が 1 つの fold の中に割り込むこともない。残るのは、終わっていない状態どうしの入れ替わりである。たとえば 1 回目の試行の `payment_failed` が 2 回目の confirm の途中に遅れて届くと、画面は一時的に `failed` になり、2 回目の結果で直る。これも避けたいアプリは、HTTP ルート側で webhook を intent id ごとに直列化し、event の `created` や retrieve の結果で古いものを捨てる。

同じ `event.id` の配送どうしは Core が待ち合わせる(上の「処理中の重複」)。別々の event の handler は並列に走りうるので、同じ注文を触る handler はアプリ側で排他する。per-intent-id mutex を Core に内蔵する案は v1 スコープ外である。

### 6.4 `reportConfirmation` の paymentMethod 補完

Stripe.js の `confirmPayment` が返す `paymentIntent.payment_method` は **id 文字列のみ**(expand 指定なしのため)であることが多い。Shell はその場合 `paymentMethod` を omit して `reportConfirmation` を投げる。

Core の succeeded 分岐は、まず `status = "succeeded"` を publish する。そのうえで `report.paymentMethod` が欠けており `this._paymentMethod` が未セットなら、`provider.retrieveIntent` を best-effort で叩いて補完する。`reportConfirmation` はこの補完を待たずに resolve する(表示用の照会が遅いことで、成功の表示や `submit()` の完了を遅らせない)。Provider 側の `retrieveIntent` は `expand: ["payment_method"]` を付けて Stripe を呼ぶので、brand / last4 を得られる。失敗しても UI は succeeded のまま、webhook 経由でさらに補完される。照会の途中なら、webhook は 2 つ目の照会を始めない。

補完に使うのは provider の `paymentMethod` そのものではなく、Core が `{ id, brand, last4 }` の 3 欄だけで組み立て直した値である(§8.2 の規則。Shell の report に同梱された `paymentMethod` と同じ)。規則に合わない値(欄の欠落・型違い・空文字・長さ上限超過)は「retrieve でカードが得られなかった」のと同じ扱いになり、`paymentMethod` は未セットのまま webhook の補完を待つ。`retrieveIntent` の結果そのものが object でない場合(`null` 等)も同じ。webhook の succeeded fold が retrieve で補完する場合も同じ。

#### 6.4.1 Stripe.js 異常応答時のフォールバック

Stripe.js の契約上、`confirmPayment` / `confirmSetup` の戻り値は `{ paymentIntent }` / `{ setupIntent }` / `{ error }` のいずれか。これが壊れて **3 つとも不在**で返ってきた場合 (stripe.js の未知バグや互換性非互換の前向きな変化)、Shell は UI を `processing` / `loading=true` のまま塩漬けにしないため以下のフォールバックを取る:

1. `stripe-checkout:unknown-status` を `detail: { source: "shell-malformed", intentId, mode, status: "", reason: "stripe.confirm returned no intent and no error" }` で dispatch
2. Core に `reportConfirmation({ outcome: "processing" })` を送る

結果、UI は `status=processing` / `loading=true` で webhook の着信を待つ形になり、webhook path が終局状態を反映する。アプリは `stripe-checkout:unknown-status` を subscribe してタイムアウト/エスカレーション policy を実装する。

通常の非同期決済(銀行引き落としなど)も `processing` のまま webhook を待つ。数日かかることがあり、Core も Shell も期限を設けない。画面には「受け付けました。確定したらお知らせします」のように出し、確定はサーバー側の webhook handler で扱う。webhook を設定していない環境では `processing` から出られない。

### 6.3 IntentBuilder 必須のふるまい

- 未登録時、`requestIntent` RPC は `{ code: "intent_builder_not_registered", message: "..." }` で即時失敗。
- builder が object を返さなければ(`return` を忘れた分岐など)`intent_builder_invalid_result`、`mode` が要求と違えば(無い場合を含む)`intent_builder_mode_mismatch` で失敗し、`idle` に戻る。
- provider の `createPaymentIntent` / `createSetupIntent` が、空でない文字列の `intentId` と `clientSecret` を返さなければ、固定メッセージで失敗し、`idle` に戻る。
- 有効な intent があるまま `requestIntent` をもう一度呼ぶと、Core は新しい intent に移る。前の intent は取り消さない(支払いの途中かもしれないため)。取り消すなら先に `cancelIntent` を呼ぶ。作成の途中で追い越された intent は、誰も confirm できないので Core が取り消す。
- これは s3-uploader の presign がデフォルトで通る挙動より**厳しい**方針。決済は誤設定が直接金額事故になるため fail-loud を選ぶ。

#### なぜ `IntentBuilder` は必須で `buildIdempotencyKey` は optional なのか

両方とも「多重請求 / 重複処理」を抑える安全弁だが、**必要性のレベルが異なる** ため設計上の扱いを分けている:

- **`IntentBuilder` は「正しく動くため」に必須**: 金額・通貨・customer はサーバー側で権威的に決定する責任の置き場であって、Shell 由来のヒントを素通しで Stripe API に投げると「ブラウザが金額を自由に改竄できる」という即時・致命的な脆弱性になる。未登録で動く仕様は安全に成立しない ─ fail-loud 一択。
- **`buildIdempotencyKey` は「転送失敗時の二重化を抑える」オプション**: 正常系では重複発行は発生しない。同じ作成の要求を送り直す経路で PaymentIntent が二重作成されるのを防ぐための追加防衛層であり(stripe-node は自分の自動再試行に自分で key を付けるので、残るのはアプリや独自 provider が送り直す場合である)、**未設定でも決済フロー自体は成立する**。small-scale / retry 事象が稀な環境では運用上問題が無いので、全員に強制する代わりに optional にしている (README §Security の "Enable idempotent intent creation" 推奨枠)。

この非対称は `s3-uploader` の registerPresign (必須) / registerPostProcess (optional) と同じ哲学 — プロダクトが破綻する装備は必須、運用ヘッジの装備は opt-in。多重化の実測リスクが高いアプリは必ず設定すること、という README の推奨文言が運用上の整合点。

**idempotency key の条件**: key は、同じ試行を送り直すときは同じで、試行が変われば違わなければならない(MUST)。Stripe は同じ key に、最初の応答をそのまま返す。少なくとも 24 時間は消えない([Idempotent requests](https://docs.stripe.com/api/idempotent_requests))。利用者とカートだけから作った key では、次のことが起きる:

- 一度離れて戻った利用者に、離れたときに取り消した intent が返り、支払えない。
- 支払いの後で同じカートをもう一度買うと、支払い済みの intent が返る。
- カートの金額が変わると、Stripe が作成を断る。

Core は 1 回の `requestIntent` で 1 回だけ provider の作成を呼ぶので、接続ごとの id に通し番号を足せば足りる(README の例)。確定していない intent は請求を起こさない。同じカートの二重の支払いを防ぐのは key ではなく、支払い済みのカートに intent を作らない `IntentBuilder` と、要素の「決着のついていない支払い」(§5.4)である。`StripeSdkProvider` は、空文字や文字列でない key を断る(`undefined` は「key なし」)。

#### 6.3.1 IntentBuilder / サードパーティ例外の運用契約

`IntentBuilder` が throw する Error は Core の `_sanitizeError` を通り、Shell 経由でブラウザ側へ到達しうる。サーバー側の呼び出し(`IntentBuilder` と provider の作成・照会・取り消し)の失敗では、カードのエラー(`card_error` / `StripeCardError`)と `[@csbc-dev/stripe]` で始まるものだけが `message` を wire に転送し、ほかは `"Payment failed."` に置き換わる。Stripe のほかのメッセージは merchant の要求やアカウントについて書かれたもので(伏せ字の API key、idempotency key、customer id など)、支払う人に見せるものではない。`code` / `type` は従来どおり転送する。支払いの結果そのもの(Stripe.js の confirm が返したエラーの報告、intent の `last_payment_error`)では、Stripe の型トークンを持つエラーの `message` を転送する。

元の例外は `stripe-checkout:server-error`(§7.4)で Core の target に渡る。運用者はこれをサーバー側でログに流すこと。流さなければ、`"Payment failed."` の原因を知る手段が無い。

allowlist は型トークンだけを見る。したがって **IntentBuilder の実装者は次の契約を守ること**:

- **Stripe の型トークンを人工的に付与しない**。例:
  - ❌ `throw Object.assign(new Error("DB credentials at 10.0.0.5 rejected"), { type: "card_error" });`
  - `type: "card_error"` を捏造すると、本来 wire 転送しない内部メッセージが allowlist を通過してしまう。
- **DB / 外部サービス由来の生例外はサニタイズしてから throw する**。例:
  - ✅ `throw Object.assign(new Error("[@csbc-dev/stripe] builder: cart lookup failed"), {});`
  - ✅ `try { ... } catch { raiseError("builder: unable to resolve amount for cart"); }`
- Stripe SDK が自然に throw する例外は **そのまま** 通して良い。支払う人に見せてよいメッセージかどうかは Core が型で決める。

この契約が破られた場合、`_sanitizeError` は Stripe API エラーとの区別がつかないため内部メッセージが wire へ漏れる。Core 側では検知できないため、アプリ実装側の責務となる。

---

## 7. Shell API(Browser)

### 7.1 HTML

```html
<stripe-checkout
  mode="payment"
  amount-value="1980"
  amount-currency="jpy"
  publishable-key="pk_live_..."
  return-url="https://example.com/checkout/complete"
></stripe-checkout>
```

**内部 mount コンテナについて**: Shell は `prepare()` が成功すると `<stripe-checkout>` の子として `<div data-stripe-checkout-mount="">` を 1 つ生成し、その div に Stripe Elements の Payment Element を mount する。`reset()` / `abort()` / `disconnectedCallback` で破棄される。この属性は **internal anchor** であり後方互換は保証しない — テストやスタイルから tag 経由 (`stripe-checkout > div`) で参照するに留め、属性値そのもの (`[data-stripe-checkout-mount]`) を CSS / JS のセレクタにハードコードしないこと。将来この命名は予告なく変更されうる。

### 7.2 JS Properties(bindable surface と同じ)

読み取り: `el.status`, `el.loading`, `el.amount`, `el.paymentMethod`, `el.intentId`, `el.error`

書き込み(inputs): `el.mode = "setup"`, `el.appearance = {...}`, `el.customerId = "..."`

### 7.3 Methods

- `el.prepare(): Promise<void>`
- `el.submit(): Promise<void>`
- `el.reset(): void`
- `el.abort(): Promise<void>`

### 7.4 Events

`stripe-checkout:status-changed`, `stripe-checkout:loading-changed`, `stripe-checkout:amount-changed`, `stripe-checkout:paymentMethod-changed`, `stripe-checkout:intentId-changed`, `stripe-checkout:error` を `CustomEvent<detail>` として dispatch。

`error` は他と違い `-changed` サフィックスを持たない(Core の `wcBindable.properties` 宣言と一致)。

追加の非 property イベント:

**Shell (`<stripe-checkout>` エレメント) 経由で dispatch されるもの:**
- `stripe-checkout:trigger-changed` — `trigger` の declarative pulse の開始/終了。`detail: true` で submit 開始、`detail: false` で終了。**エッジトリガ**: `false → true` の遷移でのみ submit を開始し、`true` が連続書き込まれても再発火しない (React / Vue の controlled prop で毎レンダ `el.trigger = true` を書いても二重送信にならない)。内部 `submit()` の reject はここでは再 throw せず、通常の `error` state / `stripe-checkout:error` で観測する。`reset()` / `abort()` が cancel パスで、trigger 自体に cancel セマンティクスはない (`el.trigger = false` は読み戻し整合のみ)。
- `stripe-checkout:appearance-warning` — `appearance` setter の hot-swap (`elements.update({ appearance })`) が throw したとき。`detail: { message, error }` を通知しつつ、setter 自体は throw せず次回 mount での反映にフォールバック
- `stripe-checkout:element-ready` — Stripe Elements の Payment Element が `ready` を発火したとき。`detail` なし。Payment Element が `loaderror`(読み込みの失敗)を発火したときは、専用のイベントは出さず、`error` に理由を立てる。`status` は `collecting` のままなので、アプリは `reset()` と `prepare()` でやり直す
- `stripe-checkout:element-change` — Payment Element の `change` イベント。`detail: { complete: boolean }` のみ (入力値そのものは PCI スコープを避けるため転送しない)
- `stripe-checkout:stale-config` — `prepare()` の途中か成功後に `mode` / `amount-value` / `amount-currency` / `customer-id` 属性が変更されたとき。`prepare()` は始めた時点の値を使い、現在の mounted Elements もその値に束縛されているため、変更を効かせるには `reset()` / `abort()` + 再 `prepare()` が必要。`detail: { field, message }`
- `stripe-checkout:input-warning` — `attributeChangedCallback` で属性値が想定形式でなかったとき。発火条件は以下のとおり:
  - `amount-value` が finite な数値に解釈できない (例: `amount-value="abc"`)。DOM 属性は raw 文字列を保持するが getter / Core 同期値は `null` に collapse するため、subscription 側でズレを検知できるよう警告する。負の値も同じ。
  - `mode` が `"payment"` / `"setup"` / 空文字 / unset 以外 (例: `mode="subscription"`)。getter は `"payment"` にフォールバックするが、属性値とのズレを警告する。
  - `publishable-key` が `pk_` で始まらない (例: 秘密キー `sk_live_...` の mispaste)。prepare() は別途 reject し、`error` にも理由を立てるが(auto-prepare でも同じ)、診断ループ短縮のため早期に警告する。
  - `return-url` のスキームが http(s) でない(`javascript:` など。値は載せず、未設定として扱う)。
  - redirect の戻りの URL で、同じパラメータが重複している、または payment と setup の両方の組がある(§4)。
  
  `detail: { field, value?, message }`。`value` は raw 属性文字列だが、機微な属性 (現状 `publishable-key`) では意図的に omit する — 明らかに誤った値であっても本物の `sk_live_...` 秘密キーである可能性があり、warning フレームに乗せると observability sink へ秘密が再伝搬してしまうため。新たに機微フィールドを追加する場合も同じ判断を踏襲する。
- `stripe-checkout:unknown-status` — Stripe.js confirm 結果または retrieve の `status` が §4 の対応表に無かったとき、あるいは Stripe.js が `{ paymentIntent, setupIntent, error }` いずれも返さない malformed レスポンスを返したとき。`detail: UnknownStatusDetail = { source, intentId, mode, status, reason? }`。`source` で派生を識別: `"shell-confirm"` (Shell `_applyIntentOutcome` default) / `"shell-malformed"` (Stripe.js 異常応答) / `"core"` (Core `_reconcileFromIntentView` default, retrieve 由来)。webhook 権威に委ねる運用のためエラーとは扱わないが、webhook 未配送時のタイムアウト / エスカレーション判断に使える
- `stripe-checkout:missing-return-url-warning` — `submit()` 到達時点で `return-url` が未設定だった場合に一度だけ発火 (prepare ライフサイクルごとに再武装)。setup モードでも発火する(iDEAL、Bancontact、SEPA などは setup でも redirect する)。`detail: { mode, message }`。redirect を要する PM (3DS cards, Konbini, wallets, Klarna, 等) では confirm 時に Stripe.js が throw する
- `stripe-checkout:dispose-warning` — remote モードの disconnect 時 best-effort cleanup (`cancelIntent` / `reset` / `unbind` / `proxy.dispose` / `ws.close`) が失敗したときに、`detail: { phase, error }` で通知。要素は DOM-detached 直前のため、`el.addEventListener` で先行登録された listener (テスト / オブザーバビリティ) のみが受け取る

**Core (`StripeCore` の EventTarget) 経由で dispatch されるもの:**
- `stripe-checkout:webhook-deduped` — 同一 `event.id` の webhook が dedup window でスキップされたとき、および処理中の最初の配送を待った重複が、その成功を受けて resolve するとき(§6.2「処理中の重複」)。`detail: { eventId, type }`
- `stripe-checkout:webhook-warning` — `fatal: false` で登録された webhook handler が throw したとき。`detail: { error, eventId, type }`(`eventId` は文字列でなければ `null`)。event の本体は載せない。PaymentIntent の全体、つまり `client_secret` を含むからである(§5.2 / §9.2)
- `stripe-checkout:server-error` — `IntentBuilder` か provider の呼び出しが失敗したとき。`detail: ServerErrorDetail = { operation, error, mode, intentId }`。`operation` は `"buildIntent"` / `"createIntent"` / `"retrieveIntent"` / `"cancelIntent"`、`error` は元の例外、`intentId` は intent がまだ無ければ `null`。結果に影響しない best-effort の呼び出し(`paymentMethod` の補完、`processing` の照会、孤児の取り消し)の失敗も含む。ブラウザにはサニタイズ後の `error` しか届かないので、運用者はこれをログに流す(§6.3.1)
- `stripe-checkout:authorizer-error` — `registerResumeAuthorizer` が登録した authorizer が throw したとき。`detail: { error, intentId, mode }` (server-side 運用者向け; 生例外は wire には流さず denial として扱う)
- `stripe-checkout:unknown-status` — Core 側の `_reconcileFromIntentView` が未知 Stripe status を観測したとき。`detail: { source: "core", intentId, mode, status }`。retrieve の `status` が文字列でなかった場合(custom provider の数値・object・`null`・欠落など)は、その値を detail に載せず `status: ""` とし、`reason: "retrieveIntent returned a non-string status (<型名>)."`(型名は `number` / `object` / `array` / `null` / `undefined` など)を付ける。local モードではこの detail が要素の CustomEvent として観測されるため、provider の値そのものは入れない

remote モードでは、Core 経由のイベントのうち property のイベント以外はブラウザに届かない。dispose 済みの Core はどれも出さない。

**listener の中の例外と再入**: Core(Node の `EventTarget`)に付けた listener が throw すると、Node では `uncaughtException` になり、既定ではプロセスが終了する。Core の処理は続くが、listener の中で捕まえること。`stripe-checkout:error` の listener から直接 `prepare()` を呼ぶと、原因が続く限り上限なく繰り返す。やり直しには間隔と上限をアプリで付ける。

`error` は `-changed` サフィックスを持たない (Core の `wcBindable.properties` 宣言と一致)。`-warning` 接尾辞は「UI を壊さない補足情報」の共通ファミリー (`appearance-warning` / `webhook-warning` / `missing-return-url-warning` / `dispose-warning` / `input-warning`)。

### 7.5 disconnectedCallback の契約

要素 DOM 削除時、Shell は以下の順序で graceful shutdown を行う:

1. `_markSupersede(true)` で parked prepare を中止マークし、進行中の prepare / submit を手放す(§5.4)
2. `_teardownElements()` で Stripe Elements iframe を同期破棄
3. remote モードの場合:
  - 現 proxy/ws ハンドルをローカル変数にキャプチャ
  - インスタンスフィールドを即時 null 化(rapid reconnect 対応)
  - 非同期 cleanup で: in-flight prepare 待機 → (孤児の intent があれば) `cancelIntent` → `reset` RPC → unbind → proxy dispose → ws close。どの RPC にも期限があるので(§8)、サーバーが答えなくても WebSocket は閉じる

**取り消すのは、誰も確定していない intent だけである**(MUST)。confirm を呼んだ intent(Stripe が確かに断ったものを除く。§4)と、resume した intent は、利用者の支払いであって孤児ではない。要素を外しても(`publishable-key` を変えても)取り消さない。Stripe は `requires_capture`(与信済みの manual capture)と `requires_action`(店頭払いの番号など)の取り消しを受け付けるので([Cancel a PaymentIntent](https://docs.stripe.com/api/payment_intents/cancel))、取り消すと、完了画面へ移っただけで支払いが無効になる。確定した後の intent を取り消すには、アプリが `abort()` を呼ぶ。

1 の手放しと 3 の即時 null 化により、同期的 `removeChild` + `appendChild` の連続呼び出しでも
`connectedCallback` が新セッションを起動し、フォームを出せる(決着のついていない支払いがあれば、先にそれを確かめる。§5.4)。

local モードでは Core を `reset()` して参照を手放す。intent は取り消さない。もう一度 DOM に戻しても Core はつながっていないので、アプリが `attachLocalCore()` を呼ぶ。

旧接続は非同期 cleanup が unbind するまで bind されたままだが、その接続から届く `update` は値にもイベントにも反映しない(`bind()` のコールバックは、自分の接続が現在の接続でなければ何もしない)。再接続した後に旧接続の `cancelIntent` / `reset` の結果(`status: "idle"`、`intentId: null` など)や旧 Core の `error` が届いても、新しい接続の値を上書きしたり `-changed` / `stripe-checkout:error` を dispatch したりすることはない。

`requestIntent` RPC in-flight 中に disconnect が起きたときは、応答を待ち、届いた intent を古い接続の上で取り消してから接続を閉じる。
既知の制約: 応答が期限までに届かなければ、intent は Stripe 自然 expiry まで残存する可能性がある。
誰も確定していないので請求は起きない。

### 7.6 Static observability hooks

Shell クラス (`Stripe`) はモジュール realm 共有の static 注入点を 2 つ公開する。
どちらも全 `<stripe-checkout>` 要素に共通で作用する global 状態のため、
テストで一時的に差し替えた場合は teardown で reset すること。

- `Stripe.setLoader(loader)` / `Stripe.resetLoader()` — Stripe.js のロード関数を差し替える。
  シグネチャは `(publishableKey: string) => Promise<StripeJsLike>`。テストでモック注入、
  あるいは複数 PK を多重ロードする CDN フォールバック等のための seam。
  default は `loadStripe` ベースで `STRIPE_JS_URL` を尊重するローダ。
- `Stripe.setLogger(logger)` / `Stripe.resetLogger()` — best-effort 経路 (remote
  disconnect の `_disposeRemoteWithBestEffortReset`、`abort()` の `_teardownElements`
  と `cancelIntent` (phase `cancelIntent`)、`reset()` と、cancel する intent が無いときの `abort()` が呼ぶ Core の
  `reset` (phase `reset`。local モードで Core の `reset()` が同期的に throw した場合、たとえば dispose 済みの Core も同じ)、
  submit 後の `reportConfirmation` (phase `report-confirmation`。confirm の直前の `confirming` の報告は phase `report-confirming`)、
  `reset()` / `abort()` の後に成立した支払い (phase `late-confirmation`)、孤児 intent の `cancelIntent` / `reset` 等) で発生した例外の観測 sink を差し替える。これらの失敗は
  呼び出したメソッド(`submit()` / `abort()` / `reset()` など)の結果を変えないため呼び出し元へは伝播しない(`abort()` は reject しない)が、黙って捨てずに必ず logger へ流す。シグネチャは `(phase: string, error: unknown) => void`。
  default は no-op。`stripe-checkout:dispose-warning` がバブルできない (要素が DOM-detached
  済み) 状況でも production observability に流すための fanout。logger が throw しても
  cleanup は継続する (内部で try/catch される)。

両者とも `private static` なので外部から `Stripe._loader = ...` のような直接代入はできない。
公開された setter / resetter のみが正規の入口。

---

## 8. Control Plane Messages

wc-bindable-protocol remote の既存ワイヤ形式に乗る(新しい message type は足さない)。独自 Shell を実装する場合はこの節が wire 契約のソース。型は [types.ts](./src/types.ts) の `IntentRequest` / `IntentRequestHint` / `IntentCreationResult` / `ConfirmationReport` / `StripeError` / `StripePaymentMethod` / `StripeAmount` と一対一に対応する。

**JsonValue 要件(`@wc-bindable/remote` ≥ 0.10)**: wire を通る値(`cmd.args`、`return.value`、`update.value`、`sync.values`)はすべて厳密な JsonValue でなければならない。以下の `?` 付きフィールドは、値が無いとき**キーごと省略**する(`undefined` を入れない)。remote 0.10 は値が `undefined` のメンバーを含むオブジェクトを `JSON.stringify` のように黙って落とさず、値全体を拒否する:

- consumer(Shell 側)— `invoke` / `setWithAck` の引数なら送信前に `WC_BINDABLE_INVALID_JSON_VALUE` で reject。
- producer(Core 側)— プロパティ値なら `update` を警告付きで破棄し、`sync` では `getterFailures` に載せる(consumer は直前の値を保持する)。コマンド戻り値なら `WC_BINDABLE_INVALID_RETURN_VALUE` の throw に置き換わる。
- `Date` / `NaN` / `±Infinity` / クラスインスタンス(`toJSON` を持っていても)/ `Map` なども同様に拒否される。トップレベルの `undefined` だけは、プロパティ値(`value` なしの `update`)とコマンド戻り値で許容される。
- remote 0.13 以降は、対になっていないサロゲートを含む文字列(またはキー)も JsonValue ではなく、同様に拒否される。throw の `message` に含まれると、throw は Core の `code` を持たない汎用の `RemoteShellProxyError`(`WC_BINDABLE_REMOTE_THROW`)に置き換わる。

本パッケージでは Shell が hint と confirmation report を省略形で組み立て(`_buildIntentHint`、`compactStripeError`)、Core がサニタイズ済み `StripeError` と `requestIntent` の戻り値を省略形で組み立て直す。`StripeError` の `message` は Core(`_sanitizeError`)でも Shell(`_sanitizeStripeJsError`、`_setErrorStateFromUnknown`)でも同じ規則で組み立てる: 対になっていないサロゲートを U+FFFD に置き換え、512 UTF-16 code unit を超えるときは末尾を `…` にして切るが、サロゲートペアの途中では切らない(その場合は 1 code unit 短くなる)。独自 Shell を実装する場合も同じ規則に従うこと。

provider が返す値も Core が組み立て直してから observable に載せる。`createPaymentIntent` / `retrieveIntent` の `amount` と `retrieveIntent` の `paymentMethod` は、provider のオブジェクトをそのまま使わず、文書化された欄だけをコピーする(規則は §8.2)。独自 `IStripeProvider` が余計な欄(内部 ID 等)や JsonValue でないメンバー(`undefined` の欄、`Date`、`NaN`、対になっていないサロゲートを含む文字列など)を含む値を返しても、それが wire に出ることはなく、`update` が破棄されたり `sync` の `getterFailures` に載ったりもしない。規則に合わない値は provider が返さなかったものとして扱う。`lastPaymentError` は `_sanitizeError` を通る(§6.3.1)。`retrieveIntent` の結果そのものが object でなければ(`null` 等)、Core はどの欄も読まず「答えが無かった」ものとして扱う(3DS resume は `code` 無しで失敗、processing の reconcile と succeeded 分岐・webhook の補完は何も変えない。§4 / §6.4)。

**エラーの伝達**: コマンドが reject したとき、throw envelope は `name` / `message` に加えて、remote 0.10 以降は producer が付けた文字列 `code` も運ぶ(`WC_BINDABLE_` 接頭辞の application code は `WC_BINDABLE_REMOTE_THROW` に置換される)。`stack` / `cause` は remote 0.11 以降、サーバーが `RemoteShellProxy` に `includeStack` / `includeCause` を指定したときだけ載る。非 `Error` の throw は `name: "NonErrorThrow"` の `Error` として届く。`declineCode` / `type` は envelope に乗らないため、完全な `StripeError` は Core が throw の直前に publish する `error` の `update`(§8.2)から読む。Shell は受け取った `code` を Stripe taxonomy(小文字のみ)で allowlist するので、remote 層が合成する大文字の `WC_BINDABLE_*` / `WCB_REMOTE_*` code が `el.error.code` に現れることはない。

**RPC の期限**: Stripe の応答を待つ RPC(`requestIntent`、`reportConfirmation`、`cancelIntent`、`resumeIntent`)の期限は 60 秒、`reset` と入力の `setWithAck` は remote の既定(30 秒)である。期限が切れると `WC_BINDABLE_TIMEOUT` で reject する。`requestIntent` が期限切れになったら、Shell は Core に `reset` を送り、後からできた intent を Core に取り消させる。期限が切れたことは、サーバーや Stripe が処理しなかったことを意味しない。stripe-node の既定は 1 回 80 秒、再試行 2 回なので、サーバー側ではまだ処理が続いていることがある。早く諦めさせたいときは、stripe-node の `timeout` と `maxNetworkRetries` を短くする。`stripe.confirmPayment` 自体には期限を設けない(3DS の画面で利用者が操作しているため)。local モードの呼び出しにも期限はない。

**RPC の失敗の報告(送信時点の窓)**: Shell が Core に送る RPC のうち、失敗を `el.error` に報告するもの(`prepare()` の `requestIntent`、3DS 復帰の `resumeIntent`、入力の `setWithAck`)は、送信の直前に「窓」(その接続と、その時点までに Core が publish した `error` の数、Shell が報告した WebSocket 切断の数)を取る。reject を受けたら次の規則で報告者を決め、1 つの失敗につき `stripe-checkout:error` を 1 回だけ dispatch する:

1. 送信後に**同じ接続で** Core が non-null の `error` を publish しており、かつ reject が remote 層の失敗でない → その publish が今回の失敗の報告である。`bind()` のミラーが `declineCode` / `type` を含む完全形で既に 1 回 dispatch しているので、Shell は何もしない(Core は `_setError` で publish してから throw し、producer は `update` を `throw` より先に送るので、reject が届いた時点でミラーは適用済み)。
2. それ以外 → Shell が reject をサニタイズして 1 回報告する。該当するのは、Core が publish せずに reject したとき(validation の `raiseError`、dispose 済みの Core、generation の supersede、同じ値で dedup された `_setError`)、remote 層の失敗(`WC_BINDABLE_` 接頭辞の code。ただし Core の throw を表しうる `WC_BINDABLE_REMOTE_THROW` は除く。consumer 側の `_TIMEOUT` / `_DISPOSED` / `_TERMINAL_FAILURE` / `_SYNC_TIMEOUT`(`sync` 応答が `syncTimeoutMs` 以内に来ない。remote 0.12 までは `_PROTOCOL_ERROR`)/ 拒否した `sync` 応答や不正な応答の `_PROTOCOL_ERROR` / 送信前の `_INVALID_JSON_VALUE`、producer が Core に触れる前に返す `_UNDECLARED_COMMAND` / `_UNDECLARED_INPUT` / `_PROTOCOL_ERROR` など。加えて、未決の呼び出し数の上限で呼び出しを始めずに断ったときの `WCB_REMOTE_PENDING_LIMIT`(consumer の `maxPendingInvocations`。送信されない)と `WCB_REMOTE_SHELL_PENDING_LIMIT`(producer の `maxPendingCalls`)。どちらの上限も remote 0.13 から既定で有効)、窓を取った接続が切断・置換された後に届いた reject である。

**切断の後に届いた reject**: 規則 1 / 2 より先に判定する。送信後に WebSocket の切断を Shell が報告していれば(`code: "transport_unavailable"`。Shell の `_connectionFailureSeq` が窓の値から進んでいる)、その RPC の reject は切断の結果(切断で proxy を破棄したときの `WC_BINDABLE_DISPOSED` など)なので報告しない。切断 1 回につき `stripe-checkout:error` は `transport_unavailable` の 1 回だけで、`el.error` もそれのまま残る。RPC 自体(`prepare()` など)は従来どおりその reject で失敗する。3DS resume の分類は変わらない(`WC_BINDABLE_*` の reject は一時的で、URL は残る)。Shell は切れた接続を手放してから `transport_unavailable` を dispatch するので、その listener の中で要素を付け直してよい。続けて、それまで値のあった `loading` / `status` / `intentId` / `amount` / `paymentMethod` が初期値に戻ったことを dispatch する(listener が要素を付け直していれば、新しい接続の値と食い違うので dispatch しない)。切断の後に始めた RPC は窓が切断より後なので、その失敗(`no core attached` など)は別の失敗として報告される。s3-uploader と同じ規則。

窓で数えるのは、その接続の初期 `sync` を適用した後に届いた non-null の `update` だけである(§4 と同じ規則)。送信前から Core にあった `error`、つまり送信前に publish されたもの(`reportConfirmation` で記録された decline、失敗した cancel、webhook の fold など)や初期 `sync` が運んだものは、今回の失敗の報告として扱わない。扱うと今回の失敗が表示されず、古い error が見えたままになる。別の接続で publish された `error` とも対応付けない。

local モード(`attachLocalCore`)にはミラーも接続も無いので、窓は常に「publish なし」と答え、Shell の報告は従来と変わらない。RPC を伴わない Shell 側の失敗(Stripe.js のロード・Elements の mount、WebSocket の初期化失敗)も、常に Shell が報告する。

confirm の確かな拒否(§4)は、Shell がその場で `el.error` に立てて 1 回 dispatch し、続けて Core に報告する。Core が publish する同じ内容の `error` は値だけを引き継ぎ、もう一度は dispatch しない(remote)。confirm の答えが失われたときは、Core が照会の結果に応じて `error` を publish する。Core に報告できなかったときだけ、Shell が自分で報告する。

best-effort の RPC(submit 後の `reportConfirmation`、孤児 intent の `cancelIntent`、`abort()` の `cancelIntent`、`reset`)は、どちらのモードでも reject を `el.error` に報告しない(`reportConfirmation`、孤児 intent と `abort()` の `cancelIntent`、`reset` は `Stripe._logger` に流す。§7.6)。Core がそれらの呼び出しで `error` を publish した場合は、ミラー(remote)または Core 自身の dispatch(local)が 1 回だけ報告する。上の規則により、その publish が後続の別の RPC の失敗の報告と取り違えられることはない。

3DS resume の失敗分類(§4「resume 失敗の分類」)は、reject の `code` か、規則 1 で今回の失敗の報告と判定された `error` の `code` だけを使う。初期 `sync` が運ぶ値も、remote 層の失敗の窓に入った別の呼び出しの publish も使わない。

既知の制約: 窓は publish の数で判定するので、同じ接続で並行している別の RPC が窓の中で `error` を publish すると、publish せずに失敗した RPC がそれを自分の報告と取り違えることがある(その失敗は表示されない)。remote 層の失敗はこの取り違えから除外される(規則 1)。

### 8.1 Shell → Core(`cmd` / 戻りは `return`)

- `requestIntent` — `args: [{ mode: "payment"|"setup", hint: { amountValue?, amountCurrency?, customerId? } }]` → `return.value: { intentId, clientSecret, mode, amount?: { value, currency } }`
  - `hint` は助言扱い(SPEC §9.3)。Shell は値の無い欄(対応する属性が未設定)をキーごと省略する。Core は欠けた欄ごとにインスタンスの入力値(`core.amountValue` / `core.amountCurrency` / `core.customerId`)で補ってから `IntentBuilder` に渡す。
  - `return.value` は provider の戻り値をそのまま返すのではなく、Core が組み立て直した値。`mode` は検証済みのリクエスト mode。`amount` は payment mode で provider が §8.2 の規則に合う値を返したときだけ `{ value, currency }` の 2 欄で組み立てて載せ、無いか合わなければキーごと省略する(setup mode では常に省略)。`value` は最小通貨単位。`StripeSdkProvider` は正の整数しか作成に使わないが、Core が確かめるのは有限の number であることだけである(§8.2)。
- `reportConfirmation` — `args: [{ intentId, outcome, paymentMethod?, error? }]` → `return.value: undefined`
  - `outcome: "confirming" | "unknown" | "succeeded" | "requires_action" | "processing" | "failed"` — `confirming` は結果ではなく、Shell が confirm を呼ぶ直前に送る知らせである。Core は `status = "processing"` / `loading = true` にし、前の `error` を消す(provider は呼ばない)。これを知らない 0.3 以前の Core は reject するが、Shell は logger に流すだけで続ける。`unknown` は confirm の答えが失われたという知らせである。Core は `retrieveIntent` で照会し、`requires_payment_method` / `canceled` か、照会にも答えが無ければ `failed` として報告の `error` を publish する。それ以外は retrieve の結果をそのまま反映する。0.3 以前の Core は reject するので、Shell が自分で `error` を見せる。`processing` は Stripe が非同期決済(bank debit 等)で返す状態で、Core は `processing` 分岐で `retrieveIntent` を一度叩いた後 webhook 経由の終局を待つ。
  - `paymentMethod?: { id, brand, last4 }` — `confirmPayment` の戻りが expand 済み object のときのみ Shell が同梱。id 文字列のみの場合は omit し、Core の succeeded 分岐が server-side retrieve で補完する(§6.4)。
  - `error?: { code?, declineCode?, message, type? }` — `outcome` が `"failed"` か `"unknown"` のときに `StripeError` の sanitized 形で同梱。`failureCode` のような flat 文字列ではない。`message` のみ必須で、Stripe.js が返さなかった欄・allowlist で落ちた欄はキーごと省略する。
- `cancelIntent` — `args: [intentId: string]` → `return.value: boolean`(その intent がもう請求できなければ `true`)
  - 有効な intent が無ければ Stripe を呼ばずに `false` を返す。呼び出し側は、取り消せたと考えてはならない。今の intent の id と違えば reject し、Stripe は呼ばない。支払いが `succeeded` の intent の取り消しを Stripe が断ったときは reject するが、`error` は publish しない(支払いの失敗ではないため)。
  - 断られた intent を Stripe がすでに `canceled` として持っていれば(前の取り消しの答えだけが失われたとき)、取り消しの成功として扱う。
  - 引数は intent id 文字列そのもの(オブジェクトで包まない)。PaymentIntent は Stripe の cancel を叩く。SetupIntent はデフォルトでは Core 側の状態 reset のみ(コスト最適化)だが、`new StripeCore(provider, { cancelSetupIntents: true })` を指定し、provider が `cancelSetupIntent(id)` を実装していれば `setupIntents.cancel` を呼ぶ。
- `resumeIntent` — `args: [intentId: string, mode: "payment"|"setup", clientSecret: string]` → `return.value: undefined`
  - 3DS redirect 戻り時と、確定に出した支払いの決着を確かめるとき(§5.4)に Shell が呼ぶ。その intent がすでに有効で `succeeded` なら、Stripe に照会せずに resolve する(`succeeded` は終わりの状態なので、照会の失敗で取り下げない)。`clientSecret` は Stripe の redirect URL から抽出した所有権証明として必須(§9.2 / §2.6 authorization model)。
- `reset` — `args: []` → `return.value: undefined`
  - Shell の `reset()` / `abort()` / `disconnectedCallback` 経由で Core を idle に戻す。Stripe API は叩かない(cancel は `cancelIntent` の役割)。

### 8.2 Core → Shell(`update`)

`StripeCore.wcBindable.properties` が宣言する 6 プロパティが、変更時に `{ type: "update", name, value }` として流れる:

- `status` — `"idle" | "collecting" | "processing" | "requires_action" | "succeeded" | "failed"`
- `loading` — `boolean`
- `amount` — `{ value: number, currency: string } | null`(payment mode のみ populate)。Core が組み立てた値で、`value` は有限の number、`currency` は対になっていないサロゲートを含まない空でない文字列、この 2 欄以外は持たない。provider の `amount` がこれに合わなければ返されなかったものとして扱う(retrieve 由来なら直前の値を保ち、`requestIntent` なら `null`)。
- `paymentMethod` — `{ id, brand, last4 } | null`。Core が組み立てた値で、3 欄とも空でない文字列(長さ上限 `id` 128 / `brand` 64 / `last4` 8。対になっていないサロゲートを含まない)、この 3 欄以外は持たない。Shell の report と provider の retrieve のどちらから来た値も同じ規則で、合わなければ返されなかったものとして扱う(report なら server-side retrieve に回り、retrieve 由来なら直前の値を保つ)。
- `intentId` — `string | null`
- `error` — `{ code?, declineCode?, message, type? } | null`(欠けた欄はキーごと省略。`undefined` の欄は持たない)

駆動元は Shell 経由の RPC 結果、webhook handler の fold、および 3DS resume の view 反映(§6.2 / §6.4)。

### 8.3 禁止事項

- card number / CVC / exp を含む message は**一切定義しない**。将来の拡張でもこれに触れない。
- `clientSecret` は `requestIntent` の `return.value` と `resumeIntent` の `args` でしか現れない。`update` / CustomEvent detail / `data-wcs` 等の observable / wire 上の他チャネルに乗せない(§5.2 / §9.2)。

---

## 9. Security

この節の宣言は `stripe-checkout` を採用する前提であり、Quick Start は production-ready ではない。

### 9.1 PCI scope(この設計が維持する範囲)

`stripe-checkout` を以下の通り使う限り、決済の PCI 影響範囲は **SAQ A** に留まる:

- `<stripe-checkout>` を DOM に配置し、card 入力を Stripe Elements の標準 iframe に任せる
- card 関連のカスタム `<input>` を**作らない**
- `paymentMethod` 以外の card 情報を observable に載せない
- webhook を Core の `handleWebhook` で受ける(署名検証を自前で書かない)

**崩れる場合**: カスタム card 入力 UI を作る、Stripe の生 API を Shell から直接叩く、`clientSecret` をログに残す、等。

### 9.2 Secret 非露出 invariant

| secret | 存在してよい場所 | 禁止 |
|---|---|---|
| `STRIPE_SECRET_KEY` | サーバー Core の constructor / Provider 内部のみ | Shell、wire、ログ、error.message(Stripe が伏せ字にしたものも含む) |
| webhook signing secret | 同上 | 同上 |
| `clientSecret` | Shell の private field、Elements への引数 | bindable surface、`data-wcs`、ログ、URL のクエリ(redirect 後の戻りは Stripe 正規仕様の範囲内) |
| PaymentMethod 生データ | Stripe Elements iframe 内のみ | `stripe-checkout` コード全体 |

auth0-gate における token 非露出と同じ哲学。

**dispose 後の残留禁止**: `StripeCore.dispose()` は以下を null 化する:

- `_webhookSecret` (webhook signing secret)
- `_userContext` (認証済みユーザーコンテキスト)
- `_provider` (`STRIPE_SECRET_KEY` を間接的に保持する `IStripeProvider` 実装への参照)

登録された `IntentBuilder`、authorizer、webhook handler と、dedup window も消す。dispose のときに進行中だった呼び出しは、自分が始めたときの provider への参照を、その呼び出しが終わるまで持つ。作成の途中で dispose された intent を取り消すためである。

マルチテナントサーバで tenant 単位に Core を生成 / 破棄する運用で、disposed Core への stray reference が残っても heap dump に secret が載らないことを保証する。`_target` (`EventTarget`) は secret を持たないため保持継続 (late-dispatch の target を維持)。`_disposed` flag が全 public command と register の入口で `raiseError` し(入力の setter は黙って無視する)、await をまたぐ呼び出しは始めに取った参照を使うため、null 化された `_provider` が誤って dereference される経路は閉じている。

### 9.3 Your Responsibilities

- **WebSocket の認証**: session cookie or bearer を upgrade 時に検証。未認証接続からの `createIntent` を許さない。

  **Core の wcBindable surface は wire に直接露出している**: `StripeCore.wcBindable.commands` には `requestIntent` / `reportConfirmation` / `cancelIntent` / `resumeIntent` / `reset` の 5 つが並び、Shell が内部的に叩く RPC がそのまま remote proxy 経由で wire にも公開される。Shell の public 4 コマンド (`prepare` / `submit` / `reset` / `abort`) は **ブラウザ側のエレメント API** であって wire プロトコルではない ─ 認証されていない(あるいは認証された別ユーザーの) WebSocket から `reportConfirmation({ intentId: "pi_victim", outcome: "succeeded" })` を直打ちされる攻撃面は残る。Core が更新するのは observable state のみで実際の入金判定は webhook ハンドラ + DB 整合性で行うため決済事故には直結しないが、`cancelIntent` はその Core の今の intent しか取り消せず、`resumeIntent` は `client_secret` の知識を要求するので、接続ごとに Core を作っていれば(§6.2)、他ユーザーの intent には届かない。1 つの Core を共有すると、この前提が崩れる。`client_secret` の漏洩にも備えるなら、IntentBuilder で `metadata.userId` を set し、`registerResumeAuthorizer` で `UserContext` と照合する。
- **`registerIntentBuilder` でサーバー側 amount 算出**: Shell からの `amountValue` / `amountCurrency` は**ヒント**であり、カート / 商品 DB / 割引計算の結果をサーバーが最終決定する。Shell 値をそのまま渡すと、ブラウザから金額改竄ができる。
- **Webhook endpoint の raw body 保全**: body-parser が JSON parse する前に生文字列を確保(Express なら `express.raw({ type: 'application/json' })`)。parse 後に再 stringify した body は署名検証に通らない。
- **Idempotency key と二重の支払い**: key は試行ごとに変える(§6.3)。支払い済みのカートには `IntentBuilder` が intent を作らないようにする。同一ユーザーからの連続 `requestIntent` は、アプリ側でレート制限する(そのたびに Stripe に intent ができる)。
- **Error sanitization**: Stripe が返す `code` / `decline_code` はそのまま返してよいが、Stripe の内部 error message、stack trace、PaymentIntent オブジェクト全体を error.message に入れて wire に流さない。Core は自分の呼び出しについてはこれを守る(§6.3.1)。アプリが足す経路も同じにする。`stripe-checkout:server-error` を購読して、元の例外をサーバー側で記録する。
- **User 分離**: `registerIntentBuilder` に渡る `UserContext` は認証済み前提。ここで customer / metadata を他ユーザーのものに向けない検証を行う。
- **Remote 切断時の再接続はアプリ側責務**: `<stripe-checkout>` の remote モード (`config.remote.enableRemote === true`) は `new WebSocket(url)` を 1 回だけ張り、`error` / `close` いずれかで `_disposeRemote` して Shell を transport 不能状態に確定させる。**自動再接続は行わない**。モバイル端末の回線瞬断 / サーバ rolling deploy / LB idle timeout 等で切断された後、ユーザーが `submit()` を叩いても、フォームが残っていても confirm は呼ばれず、`no core attached.` で reject する(カードだけが請求されるのを防ぐ)。復旧は以下のいずれか:

  1. 切断 event (`stripe-checkout:error` with `code: "transport_unavailable"`) を listen し、アプリ側で element を `removeChild` → `appendChild` で再マウント (推奨)。この listener の中で付け直してもよい。**同じインスタンスを付け直すこと。** confirm の途中で切れていた場合、要素は先にその支払いの決着を確かめ、二重の支払いを防ぐ(§5.4「決着のついていない支払い」)。新しいインスタンスはそれを知らない。この event は切断 1 回につき 1 回だけ dispatch され、切断で reject された進行中の RPC が別の `stripe-checkout:error` を足すことはない(§8)。
  2. ページ全体を reload する。要素の記憶は失われるので、サーバーで支払い済みのカートを見分けられる場合に限る。
  3. 将来的に `reconnect-on-close="true"` 等の opt-in 属性が提供される可能性はあるが v1 では実装しない。

  ポリシー: 自動再接続を Shell に埋めると、(a) 指数 backoff / jitter 等の選択がアプリに押し付けられ、(b) 接続中の `_preparePromise` / `_submitPromise` の扱いが s3-uploader 側 presign と整合せず、(c) 無限リトライで Stripe API を叩き続けるリスクが発生する。アプリが明示的に再マウントする方が副作用を観察しやすい。

### 9.4 Threat model(短縮版)

| 脅威 | 緩和 |
|---|---|
| 金額改竄 | `registerIntentBuilder` 必須、Shell 値はヒント扱い |
| card data 漏洩 | Elements iframe 隔離(設計上コードで触れない) |
| webhook forgery | `handleWebhook` の署名検証、raw body 必須 |
| replay attack(webhook) | Stripe の `timestamp` 検証(provider 層で実施) |
| clientSecret 漏洩 | observable / wire 非露出(resume の引数として一度だけ通るが保存せず)、Shell private 保持 |
| 認証バイパス(他ユーザーの決済) | WebSocket 認証 + `UserContext` に基づく builder 検証 |
| 他人の intent を URL で resume / cancel | resume は `clientSecret` 知識を所有権証明として要求(Stripe 自身の authorization model)。bare intent id だけでは通さない。cancel はその Core の今の intent に限る。追加で `registerResumeAuthorizer` による metadata/tenant 検証を推奨 |

---

## 10. Non-goals(v1)

以下は v1 スコープ外。将来 v2 以降で扱う。

- **Stripe Checkout / Payment Links**: redirect 型のため Elements 前提の現設計に直接は載らない。別コンポーネント `<stripe-checkout-checkout>` を将来検討。
- **Subscriptions UI(Customer Portal)**: Portal も redirect 型。intent 系とは別カテゴリ。
- **Stripe Connect(platform payments)**: OnBehalfOf / destination charge などのマルチテナント構造は Core API に別軸の設計が要る。
- **複数通貨の動的切替え UI**: 現状 `amount-currency` は固定入力として扱う。
- **PayPal / Square / Adyen**: `payment-abstract` 抽象として v2 以降に上載せ。UI 資産(Elements 相当)の差が大きく、wire format 統一だけでは dent が浅い。

---

## 11. Package Layout(実装時)

```
stripe/
  SPEC.md                       (this document)
  README.md                     (quick start / install / API ref)
  package.json                  @csbc-dev/stripe
  src/
    core/StripeCore.ts
    components/Stripe.ts        (<stripe-checkout> HTMLElement)
    providers/StripeSdkProvider.ts  (IStripeProvider, stripe-node wrap)
    internal/                   (Core / Shell 共通の小さな helper)
    config.ts
    types.ts
    bootstrapStripe.ts          (要素の登録と設定)
    registerComponents.ts
    index.ts                    (browser barrel)
    server.ts                   (server barrel, no HTMLElement)
  docs/                         (検証の記録)
  examples/
  __tests__/                    (vitest)
  tests/                        (playwright e2e, Elements mount 検証)
```

- npm scope: `@csbc-dev/stripe`
- tag: `<stripe-checkout>`
- dependencies: `@wc-bindable/core` / `@wc-bindable/remote`(`^0.14.0`。remote は §8 の JsonValue 要件を強制する。サーバー側で `RemoteShellProxy` を自前で組む場合も 0.10 以降を使う。0.14 の client が相互運用を保証するのは 0.10 以降のサーバーである)
- engines: Node.js 22 以降(`engines.node >=22`。`@wc-bindable/*` 0.13 以降が同じ下限を宣言している)
- peerDependencies: `stripe`(server Provider が使う。optional: true)、`@stripe/stripe-js`(Shell がロードに使う。optional: true)

### 11.1 Runtime requirements(server entry)

`@csbc-dev/stripe/server`(= `StripeCore` / `StripeSdkProvider`) は **Node.js 専用**で、Node.js 22 以降を要する(§11 の engines):

- `StripeCore` は `clientSecret` 定数時間比較に `node:crypto` の `timingSafeEqual` と `Buffer` を使う(`src/core/StripeCore.ts` の `clientSecretEquals`)。
- `StripeSdkProvider` は `stripe` (stripe-node) を直接ロードする。stripe-node は内部で Node-only モジュール (`node:https`, `node:zlib`, `node:tls`) を使う。

CSBC の一般原則として "Core は EventTarget のみ要求するので Deno / Workers でも動く" と書かれているが、`@csbc-dev/stripe` の場合はこの一般原則を **意図的に Node 専用に絞っている**:

1. Stripe webhook 署名検証(stripe-node の `webhooks.constructEvent`)が Node の `crypto` ハッシュ API に依存する。
2. `clientSecret` の constant-time compare は Web Crypto に同等 API がない(`crypto.subtle.timingSafeEqual` は ECMAScript 標準にも Web Crypto WG にも存在しない)。

将来 Deno / Workers / Bun への移植が必要になった場合は、`clientSecretEquals` を自前 XOR ループに書き直し、provider seam を runtime ごとに分岐させることで対応可能だが、v1 では Node-only と確定している。

---

## 12. Versioning

- v1.0: 本 SPEC の範囲(PaymentIntent + SetupIntent + webhook + 3DS)
- v1.x: Appearance API の preset、i18n、Apple Pay / Google Pay の Payment Request Button 統合
- v2.0: `payment-abstract` 抽象との統合、または Checkout / Connect 追加に伴う breaking change が必要になった時点

> Note: ここでの "v1.0" は **SPEC のバージョン**であって `@csbc-dev/stripe` パッケージのバージョンではない。npm 上の `@csbc-dev/stripe@0.x` は SPEC v1 の実装フェーズで、API は SPEC v1 の輪郭に従いつつ実装ディテールがまだ揺れる可能性があることを `0.x` で表明している。パッケージが `1.0.0` に上がるのは実装が安定した時点で、それより前から SPEC v1 の不変条件 (PCI scope / clientSecret 非露出 / IntentBuilder 必須 / webhook raw body 等) は維持される。
