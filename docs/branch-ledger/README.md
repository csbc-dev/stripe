# 分岐台帳による仕様漏れの検出: stripe v0.3.0

> **Summary (English).** On 2026-12-15 we looked for gaps in this package's specification with a *branch ledger*: every condition in SPEC.md is turned into questions about what happens when it does not hold. The ledger was written from SPEC.md and frozen before `src/` was read, then checked against the source, mostly by running it. 174 questions, 69 hits, 46 findings (6 high, 9 medium, 31 low). All 46 are addressed in the change set this record belongs to. Two independent reviews and a randomized test then found further payment bugs, some of them introduced by the fixes; those are listed below as well. Payments were checked against a stand-in built from Stripe's documentation, not against the real Stripe. The rest of this record is in Japanese, like the method it reports on.

2026-12-15 に、v0.3.0(d7b721d)の [SPEC.md](../../SPEC.md) を「条件が成り立たない側で何が起きるべきか」という問いで調べ、仕様漏れを 46 項目見つけた。重さは高 6、中 9、低 31。46 項目すべてについて、同じ日にメンテナが推奨案を採ると決め、コードか文書を直した。

この文書は、何を調べ、何を決め、どう直したかの記録である。いまの決まりは SPEC.md にある。食い違うときは SPEC.md が正しい。台帳の全行は [rows.md](rows.md) にある。

**確かめていないこと**: 本物の Stripe で支払いはしていない。作成、取り消し、idempotency key の再生、confirm は、Stripe の公式文書をもとに書いた代役で確かめた。本物に触れたのは、無効な API key のエラー文だけである。次の 2 つは、テスト用の key で確かめる価値がある。

- 支払い済みの PaymentIntent をもう一度 confirm したときに Stripe.js が返すエラーの形(`payment_intent_unexpected_state` と `payment_intent`)。U-4 の直しの一部がこの形に頼っている。
- `requires_capture` と、コンビニ払いの `requires_action` の intent を、要素を外したときに取り消さないこと。

## 手順

1. SPEC.md の条項から、条件が崩れた場合を 1 行に 1 つずつ書き出した。実装を開く前に 174 行で固定した。当たりの線引きと予想も、その前に固定した。
2. README、`src/`、テストの順に照合し、111 行は実際に動かして確かめた。動かしたのは stripe-node 17.7、`@wc-bindable/remote` 0.14、happy-dom、Chromium 147 である。実装を読んで気付いた 11 行は分けて数えた。
3. 直した後、同じ確認をもう一度行った。
4. 直したコードを、経緯を知らない読み手(別の Claude)に 2 回レビューさせ、操作の順番をランダムに変える試験を作って走らせた。見つかったことは「[直した後に見つかったこと](#直した後に見つかったこと)」にある。

行の判定:

| 判定 | SPEC.md から作った行 | 実装を読んで足した行 |
|---|---|---|
| 未決(決まりがないか、成り行きで動いている) | 49 | 5 |
| 文書と実装の食い違い | 12 | 5 |
| 文書の中の食い違い | 8 | 1 |
| 実装だけが決めている | 61 | 0 |
| ほかの文書(README)だけが決めている | 4 | 0 |
| 文書どおり | 37 | 0 |
| 見ていない | 3 | 0 |
| 計 | 174 | 11 |

## 決めたことと直したこと

U は未決、X は文書と実装の食い違い、M は文書の中の食い違いだったもの。

### 高

| 項目 | 見つかったこと | 決めたこと、直したこと |
|---|---|---|
| U-1 | README の例の idempotency key は利用者とカートで固定だった。一度離れて戻った利用者に取り消し済みの intent が返り、24 時間支払えない | key は試行ごとに変える。README と provider の警告を直し、条件を SPEC §6.3 に書いた |
| U-2 | confirm の途中で WebSocket が切れると、SPEC が勧める再マウントで新しい intent ができ、二重に支払える | 要素が確定に出した支払いを覚え、次の接続で決着を確かめる。取り消せたときだけ新しいフォームを出す。忘れてよい場合を 3 つに限る(SPEC §5.4) |
| U-3 | 要素を外すと、与信済みの manual capture や店頭払いの番号まで取り消す | confirm を呼んだ intent は、外しても取り消さない(SPEC §7.5) |
| U-4 | 支払い済みの `succeeded` が、2 回目の `submit()` や遅れた報告で `failed` に戻る | `succeeded` をその intent の終わりの状態とする(SPEC §4) |
| U-5 | README が「1 プロセスに 1 Core」を勧めていた。ほかの利用者の支払いの状態とカードの下 4 桁が見える | README から消し、Core は 1 接続に 1 つと決めた(SPEC §6.2) |
| U-6 | 利用者がつながっていないと、支払い成功の webhook を処理する Core がない | 注文の確定は常駐の webhook 用 Core で行う。README と例のサーバーを直した(SPEC §6.2) |

### 中

| 項目 | 見つかったこと | 決めたこと、直したこと |
|---|---|---|
| X-1 | 付け直しや `reset()` の後に前の Promise が残り、フォームが出ない | 進行中の prepare と submit を手放す(SPEC §5.4) |
| X-2 | confirm の途中も `status` が `collecting` のまま | confirm の直前に `confirming` を報告し、`processing` にする。redirect の前に `requires_action` を立てるという記述は、できないので消した |
| M-1 | 429 や期限切れの API key まで「決定的な失敗」として redirect の URL を捨てる | 4 つの code を一時的な側に入れた(SPEC §4) |
| M-2 | `webhook-warning` の detail に `client_secret` が入る | detail を `{ error, eventId, type }` にした |
| U-7 | `reset()` の後、フォームが戻らない。例のページは再読み込みするまで払えない | 自動では prepare しないと書き、4 つの例を直した |
| U-8 | カード表示用の照会が、成功の表示と webhook の handler を止める | 照会を待たない |
| U-9 | Payment Element が読み込めなくても分からない | `loaderror` を `error` に出す |
| U-10 | `"Payment failed."` の本当の原因を運用者が見られない | `stripe-checkout:server-error` を足した |
| U-11 | builder や provider が何も返さないと `processing` のまま止まる | 形を検査して `idle` に戻す |

### 低

| 項目 | 直したこと |
|---|---|
| X-3 | 追い越された、または途中で dispose された resume は、`code` なしで reject する。成功として終わらない |
| X-4 | 作成の途中で dispose されても、できた intent を取り消す |
| X-5 | `clientSecret` を `#private` にした。XSS への防御だという言い切りは弱めた |
| X-6 | 負の `amount-value` は無いものとして扱う |
| X-7、X-9、X-10、X-12、X-13、X-14 | SPEC を実装に合わせた |
| X-8 | `requires_capture` を成功として報告し、`unknown-status` を出さない |
| X-11 | SPEC の `IntentBuilder` の型に `mode` を足した |
| M-3 | サーバー側の失敗では、カードのエラー以外の Stripe のメッセージを伏せる(SPEC §6.3.1)。元の例外は U-10 のイベントに出る |
| M-4、M-5 | SPEC の中の食い違いを直した |
| U-12 | Stripe を待つ RPC に 60 秒の期限を付けた(SPEC §8)。webhook の handler と confirm には付けない |
| U-13 | `processing` のまま webhook を待つときの指針を書いた |
| U-14 | resume の認可中に webhook が届いたら、もう一度照会する |
| U-15 | `amount_capturable_updated` を反映する。与信の取り消しと一部だけの capture は反映しないと書いた |
| U-16、U-17 | SPEC に書いた |
| U-18 | redirect のパラメータが重複した URL では `error` を立てる |
| U-19 | `publishable-key` の誤りを、自動の prepare でも `error` に立てる |
| U-20 | prepare の途中の変更でも `stale-config` を出す |
| U-21 | `failed` のときは必ず `error` がある |
| U-22 | 成功したら、前の試行の `error` を消す |
| U-23 | カードの拒否の通知は 1 回だけ(remote) |
| U-24 | authorizer は `true` だけを許可とする。throw したときも拒否するが、一時的な失敗として扱う |
| U-25 | 空の idempotency key を断る |
| U-26、U-27 | listener の例外と、`error` の listener からの `prepare()` について注意を書いた |

実装だけが決めていた 61 行のうち、使う人に効くものは SPEC に書き足した(拒否の後の `submit()`、`submit()` が reject する場合、反映する webhook の種類、登録は後勝ち、など)。

## 台帳が見落としていたこと

直している間に見つかった。どちらも、台帳に行がなかった。

- **`reset()` の後の二重の支払い。** confirm の途中で `reset()` して払い直すと、請求が 2 件になる。X-1 の欠陥(前の Promise が残る)が、たまたまこれを塞いでいた。X-1 だけを直すと開くので、U-2 の仕組みを `reset()` と `abort()` の後にも使うようにした。
- **`loading` の定義。** SPEC は Stripe.js の読み込み中も `true` と書いていたが、実装は一度もそうしていない。SPEC を直した。

## 直した後に見つかったこと

46 項目を直した版に、請求に関わる穴がまだあった。台帳にあった穴の残りと、直しが新しく開けた穴の両方である。

| 見つけた方法 | 見つかったこと | 直し方 |
|---|---|---|
| 1 回目のレビュー | confirm の答えが失われると「拒否」として扱い、支払いを忘れる。払い直すと二重に請求される | 確かな拒否だけを失敗とし、それ以外は Core が Stripe に照会する(`outcome: "unknown"`。SPEC §4) |
| 1 回目 | 遅れて届いたイベント、`abort()` のすれ違い、authorizer の失敗で、支払いの記憶が消える | 忘れてよい場合を SPEC に列挙し、イベントでは忘れない |
| 1 回目 | 支払い済みの要素が、付け直しや遅れて届いた `publishable-key` で新しいフォームを出す | 3DS の戻りも同じ記憶で扱う |
| 2 回目のレビュー | Core が照会に答えられないと、確定の開始時に出した `processing` を Stripe の答えと読み違え、`reset()` で忘れる | 報告が届いたときだけ表示を信じる |
| 2 回目 | 前の prepare を待つ `abort()` が、後から始まったフォームと支払いを取り消す | 待った後に世代を確かめる。取り消しと確認は 1 つずつ行う |
| 2 回目 | 付け直した後、まだ動いている confirm の支払いを取り消す。遅れて届いた成功を捨てる | confirm が動いている間は待ち、届いた答えで表示を改める |
| 2 回目 | 3DS から戻ったとき authorizer が throw すると URL を捨て、新しいフォームを出す | throw を一時的な失敗とする |
| ランダムな試験 | Core が intent を読む間に confirm が終わると、古い読み取りをもとに与信を取り消す | confirm が終わっていたら読み直す |
| ランダムな試験 | 口座振替の処理中に `reset()` すると忘れる。アプリには confirm の途中と見分けがつかない | `processing` を見せていても忘れない |

ランダムな試験は [`__tests__/paymentInterleavings.test.ts`](../../__tests__/paymentInterleavings.test.ts) に残した。8 つの設定で 2,500 通りずつ、計 20,000 通りを走らせ、決まりを破るものは無かった。同じ試験は、その前の 2 つの版では二重の請求を見つける。

この試験でも残る、仕様どおりの動きが 2 つある。

- confirm の答えが失われ、サーバーも Stripe に届かないと、支払い済みでも `failed` と見える。webhook が届くか、同じフォームでもう一度払おうとすると、成立が分かる(同じ intent なので二重にはならない)。
- manual capture で確定の途中に `reset()` と `prepare()` を呼ぶと、行われたばかりの与信が取り消されることがある。請求は起きない。

## 手順のかかり方

| 出どころ | 行 | 当たり | 中以上 | 高 |
|---|---|---|---|---|
| 自由に挙げた行 | 56 | 23(41%) | 10 | 4 |
| 待ちの表 | 29 | 21(72%) | 10 | 1 |
| 値の一覧 | 23 | 8(35%) | 4 | 4 |
| 入力の構造と端 | 29 | 6(21%) | 2 | 0 |
| 否定と限定の言い切り | 20 | 7(35%) | 3 | 1 |
| コールバックの例外、再入、破棄の後 | 17 | 4(24%) | 0 | 0 |
| 実装を読んで足した行 | 11 | 11(100%) | 5 | 3 |

- SPEC.md が黙っていたのは 118 行(68%)で、その半分は実装だけが決めていた。
- 待ちの表がいちばん当たった。重い項目は、自由に挙げた行と値の一覧から多く出た。U-1 は「鍵は同じだが中身が違う場合」という問いから出た。
- 同じ危険への守りが、一方の経路にだけあるものが 3 つあった(U-4、U-11、M-2)。守りのある経路を見つけたら、同じ値を書く別の経路を問う価値がある。
- 過去に修正を重ねた所(webhook の重複、webhook の処理中の dispose)と、金額の端からは、1 つも出なかった。
- 1 つの欠陥が別の欠陥を塞いでいることがある。台帳の行は 1 つずつ見るので、これは出てこない。直した後に、同じ確認をもう一度通す必要がある。
- 台帳は「条件が 1 つ崩れたら」を問う。2 つの待ちがすれ違う順番は、問いにしにくい。重い残りはそこにあった。待ちの多い部品では、台帳の後に順番を変える試験を足す価値がある。
- 確認の環境が誤った当たりを 1 つ作った。`console.log(core)` の中身は happy-dom では出るが、Node では出ない。

割り引いて読む点: 台帳を作ったのも、判定と重さを付けたのも Claude である。このリポジトリの過去の修正にも Claude が関わっていて、台帳を固定する前に CLAUDE.md が読み込まれていた。当たりの割合は、実装を知らない読み手が出す値より高めのおそれがある。
