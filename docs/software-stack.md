# My Library 技術構成

管理画面・資料閲覧・MCPを別々のCloudflare Workersに配置する。本人のブラウザとMCPクライアントはCloudflare Accessを通して利用する。個人用の非公開運用と検証条件は[企画書](requirements.md)と[ソフトウェア要件](software-requirements.md)に従う。

## 再利用する部分

- 閲覧・管理UIはHTML・CSS・Vanilla JavaScriptで構成する。実装前に上流の一覧、モバイル表示、テーマの依存関係を確認し、必要な部分を使ってローカルプロトタイプを作る。[上流のWeb UI](https://github.com/minorun365/html-share/tree/main/web)・[lightテーマ](https://github.com/minorun365/html-share/tree/main/themes/site)
- 上流のコード・資産を取り込む際にApache License 2.0とNOTICEを同梱し、元の著作権表示を維持する。変更したファイルには変更した旨を明示する。[上流のLICENSE](https://github.com/minorun365/html-share/blob/main/LICENSE)・[NOTICE](https://github.com/minorun365/html-share/blob/main/NOTICE)

資料の生成には別管理のスキルを使う。My Libraryは生成済みの自己完結型HTMLをMCPの `publish_html` などで受け取り、資料作成用のスキルやテンプレートは同梱しない。

## Cloudflare上の役割

| 構成 | 役割 |
| --- | --- |
| 管理用Worker（TypeScript） | 管理画面、HTMLとPDFの登録・差し替え、一覧、検索、状態の同期、整理操作を担当する。ブラウザの管理画面から開いたPDFも、標準ビューアに原本を直接配信する。 |
| MCP Worker（TypeScript） | 本人のOAuth認証でHTML資料の登録・更新・検索・取得を提供する。 |
| 閲覧用Worker（TypeScript） | 管理用とは異なる `workers.dev` ホスト名で、本人用の安定した資料URLを提供する。非公開ストレージから本文を取得し、HTMLを隔離して表示する。PDFは標準ビューアに原本を直接配信する。 |
| R2 | HTMLとPDFの原本を非公開バケットに保存する。Workerからバインディング経由で取得し、R2の公開配信は無効にする。 |
| D1 | 資料ID、形式、タイトル、プロジェクト、HTML本文の検索用テキスト、未読・既読、お気に入りを保存する。URLはタイトルやプロジェクト名の変更に依存させない。 |

登録・更新・削除では、本文と一覧・検索が同じ資料の状態を指す必要がある。削除はまずゴミ箱へ移す論理削除とし、30日経過した資料は管理用WorkerのCron Triggerが日次でR2・D1から完全に削除する。R2とD1への書き込みの片方が失敗した場合や再試行時にも、成功と応答した内容と閲覧結果が一致するようにする。

## 認証と資料の隔離

- 管理画面・閲覧ホスト・MCPには、本人のメールアドレス1件に限るAccessポリシーとGitHub SSOを適用する（MCPはManaged OAuthを併用する。MCP Server Portal経由の接続は、Origin専用のService TokenとPortalトークンの両方がそろったときだけ受け付ける）。インフラ管理用の認証情報は別に扱う。[GitHub IdP連携](https://developers.cloudflare.com/cloudflare-one/integrations/identity-providers/github/)
- PDFの登録・差し替えは管理APIの本人認証・同一オリジン検査・専用ヘッダーを必須とする。本文は `application/pdf` のバイナリ、`X-My-Library-Metadata` はJSONを `encodeURIComponent` で符号化した登録情報。受信したバイト数とPDFの先頭・末尾・相互参照先を確認してから保存する。PDF全体の構文や表示可否までは判定しない。
- HTML資料のURLからは信頼できる閲覧画面を返し、資料本文を隔離された表示領域（`allow-same-origin` のないsandbox付きiframeと二層のCSP）で実行する設計を基本とする。管理画面で一覧の横に資料を出すときも、同じ隔離を使う。管理用Workerが `/d/<id>?embed=1` に、操作ボタンを除いた閲覧画面を返し、管理画面がそれをiframeで読み込む。この応答だけは同じオリジンからの埋め込みを許し（`frame-ancestors 'self'`）、閲覧用Workerと通常の閲覧画面は埋め込みを拒否し続ける。管理画面のCSPは `frame-src 'self'` に限る。資料は管理画面と別の不透明なオリジンで動くため、管理画面の内容・Cookie・管理APIには届かない。閲覧画面は資料を受け取るだけで、管理画面がその資料を開くまでiframeに置かない。先に取得した次の未読のスクリプトが、開く前に動くことはない。資料のスクリプトからブラウザの履歴を動かす操作（`history.back()` など）は、資料より先に差し込むスクリプトで無効にし、一覧と資料の行き来を乱さないようにする。通すのは、拡大した図が直前に積んだ履歴を1つ戻す場合だけである。資料が同じ印を付けた履歴を自分で積んでも、戻せるのはその1つまでで、開く前の画面へは戻れない。資料が一覧を覆うiPhoneの幅では、資料内のリンクやスクリプトによる移動も、読み込み中から履歴に積まない。スクリプトが `location.hash` を直接書き換える移動と、リンクが押された知らせを資料のスクリプトが途中で止める移動には、差し込むスクリプトが届かない。管理画面の中の資料は、自分が操作されている間（押された直後を含む）だけ、スクリプトから自分の要素にフォーカスを移せる。検索欄に入力している途中や、別の資料を読んでいる間に、入力先を奪わないようにするためである。別オリジンの資料が押されたことも、資料が一覧を覆っているかどうかも、互いには分からない。そのため差し込むスクリプトは管理画面へ「準備できた」「押された」「Shift+Tabで出る」とだけ伝え、管理画面は「一覧を覆っている」か「一覧の横にある」かと、「見えなくなった」ことだけを伝える。前者が届くまで、資料は履歴に何も積まない。資料側は前者に「まだここにいる」と返し、後者では開いたままの拡大図を閉じる。図の履歴を戻した後（図がなければすぐ）に、その要求専用のMessageChannelで完了を知らせる。管理画面は資料の枠を外す前に最長500ミリ秒だけ待つ。返事の内容で移動先や既読を決めることはない。資料の外へのリンクで資料が消えたことは、枠がもう一度読み込まれたのに返事がないことで見分ける。資料のスクリプトがこれらの合図を偽っても、変わるのは、図を閉じる待ち時間、フォーカスの扱い、この案内を出すかどうか、検索や絞り込みを終えたときにその資料を開いたままにするかどうか（押された資料は、本人が選んだものとして残す）だけである。スクリプトは自動で実行するが、通信・WebRTC・動的実行・難読化・入れ子フレームを使う資料は、本人が資料を信頼して操作を有効にするまで止める。主要ブラウザがCSPの`webrtc`指定を強制しないため、資料のスクリプトより先に差し込むスクリプトでWebRTCを無効化し、入れ子フレームを挿入直後に除去する。同一オリジン権限は付与しない。CSP（コンテンツセキュリティポリシー）で資料の外部接続や外部資源の読み込みを制限する。管理API側でも資料からのリクエストで本人の権限を行使できないようにする。[sandbox](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy/sandbox)・[connect-src](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy/connect-src)

## 管理画面のサイト連携

`workers.siteNavigation` が `true` の場合だけ、設定生成時に管理用 Worker へ `SITE_NAVIGATION=1` を渡す。管理画面は同一オリジンの `/_rail/site.js` を `async` で読み込む。対応ブラウザーでは `blocking="render"` で最初の描画をナビに合わせる。配色スクリプトの起動から 150 ミリ秒後には描画を許可するため、応答が止まっても資料一覧・検索・閲覧を使える。配信ルートとサイト一覧はサイト側で管理する。資料の HTML、閲覧用 Worker、MCP にこのスクリプトは加えない。既存の CSP と資料の sandbox は維持する。

管理画面は `html[data-site-shell="1"]` を連携の目印にし、共通ナビゲーションが設定する属性と CSS 変数に従って自分の画面を配置する。連携中は `data-site-navigation` が付き、左端に `--site-rail-width` の幅を確保する。ナビが先に届いたときは、管理画面のスクリプトが起動する前から CSS で `data-site-theme` の色を使う。狭い画面などでは `data-site-compact` を受けて `[data-site-switch]` ボタンを表示する。サイトメニューと開閉処理はサイト側が持ち、管理画面は `data-site-menu-open` の間、資料一覧のスクロールを止める。

管理画面の起動時と `window` の `site-navigation-ready` 通知時に `window.siteShell` のバージョン 1 を確認する。`theme` は `auto`、`light`、`dark` のいずれかで、`resolvedTheme` は実際の明暗を表す。設定変更は `setTheme()` に渡し、`window` の `site-theme-change` で現在値を読み直す。管理画面は新たに読み込む資料の `?embed=1` に `theme` を添える。埋め込みの指定は Cookie に保存しない。読み込み中の資料には新しい色を渡し直す。裏で取得を終えた未起動の資料は、開くときに新しい色で取得し直す。すでに開いた資料は再読み込みしない。管理画面は次回の初期表示用に、連携時の表示色を自分のホストの `ml_theme` に控える。接続前や通信失敗時は、単独利用時と同じく `ml_theme` と `?theme=` を使う。

管理画面はブラウザーのアドレスバーに伝える色を `theme-color` 一つで管理する。初期値は管理画面の CSS から取り出し、配色や閲覧状態が変わるたびに更新する。スマートフォンで資料が一覧を覆っている間は紙面の色に合わせる。

## 構成の管理とデプロイ

Gitで管理するのはWorker共通の設定とD1のマイグレーション。各Workerの本番設定は、Wranglerのひな形と非公開のAccess設定から生成する。Accessの対象・認証方式・許可ルールもリポジトリに定義し、小さなスクリプトでCloudflare公式APIに反映する。再実行では既存設定を照合し、シークレットの値はコミットしない。[Wrangler設定](https://developers.cloudflare.com/workers/wrangler/configuration/)・[WorkersのAccess保護](https://developers.cloudflare.com/workers/configuration/cloudflare-access/)

ローカルプロトタイプで主要操作を確認し、Wranglerのローカル環境でR2・D1との接続とE2Eテストを行う。本番は3つのホストのAccess設定を先に適用する。保護を確認できるまでデプロイを進めず、プレビューURLなどに未保護の入口を残さない。デプロイ後に本番で認証と非公開性を再確認する。PDFの登録・更新は管理画面で行う。

## 実装時の判断と未検証事項

- **実装時に決めること**　具体的なホスト名、APIのパス、D1のテーブル定義・検索クエリ、R2のキー、画面配置、テストツール。初期版の技術選定に追加の判断待ちはない。
- **実装時に検証すること**　JavaScriptを有効にした資料の隔離。通信APIに加え、外部画像・フォーム・画面遷移を通じた送信と、本人のログイン中の管理操作を対象にする。Mac・iPhoneで防止を確認できない経路が残れば、隔離方法を見直してからデプロイする。
- **本番で検証すること**　3つのホストそれぞれの認証、iPhoneのホーム画面起動、トークンの権限、未認証アクセスの拒否、R2の非公開性。これらの結果は初期版の受け入れ時に記録する。
