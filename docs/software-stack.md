# My Library 技術構成

管理画面・資料閲覧・MCPを別々のCloudflare Workersに配置する。本人のブラウザとMCPクライアントはCloudflare Accessを通して利用する。個人用の非公開運用と検証条件は[企画書](requirements.md)と[ソフトウェア要件](software-requirements.md)に従う。

## 再利用する部分

- 閲覧・管理UIはHTML・CSS・Vanilla JavaScriptで構成する。実装前に上流の一覧、モバイル表示、テーマの依存関係を確認し、必要な部分を使ってローカルプロトタイプを作る。[上流のWeb UI](https://github.com/minorun365/html-share/tree/main/web)・[lightテーマ](https://github.com/minorun365/html-share/tree/main/themes/site)
- 上流のコード・資産を取り込む際にApache License 2.0とNOTICEを同梱し、元の著作権表示を維持する。変更したファイルには変更した旨を明示する。[上流のLICENSE](https://github.com/minorun365/html-share/blob/main/LICENSE)・[NOTICE](https://github.com/minorun365/html-share/blob/main/NOTICE)

資料の生成には別管理のスキルを使う。My Libraryは生成済みの自己完結型HTMLをMCPの `publish_html` などで受け取り、資料作成用のスキルやテンプレートは同梱しない。

## Cloudflare上の役割

| 構成 | 役割 |
| --- | --- |
| 管理用Worker（TypeScript） | 管理画面、HTMLとPDFの登録・差し替え、一覧、検索、状態の同期、整理操作を担当する。 |
| MCP Worker（TypeScript） | 本人のOAuth認証でHTML資料の登録・更新・検索・取得を提供する。 |
| 閲覧用Worker（TypeScript） | 管理用とは異なる `workers.dev` ホスト名で、本人用の安定した資料URLを提供する。非公開ストレージから本文を取得し、HTMLを隔離して表示する。PDFは標準ビューアに原本を直接配信する。 |
| R2 | HTMLとPDFの原本を非公開バケットに保存する。Workerからバインディング経由で取得し、R2の公開配信は無効にする。 |
| D1 | 資料ID、形式、タイトル、プロジェクト、HTML本文の検索用テキスト、未読・既読、お気に入りを保存する。URLはタイトルやプロジェクト名の変更に依存させない。 |

登録・更新・削除では、本文と一覧・検索が同じ資料の状態を指す必要がある。削除はまずゴミ箱へ移す論理削除とし、30日経過した資料は管理用WorkerのCron Triggerが日次でR2・D1から完全に削除する。R2とD1への書き込みの片方が失敗した場合や再試行時にも、成功と応答した内容と閲覧結果が一致するようにする。

## 認証と資料の隔離

- 管理画面・閲覧ホスト・MCPには、本人のメールアドレス1件に限るAccessポリシーとGitHub SSOを適用する（MCPはManaged OAuthを併用する。MCP Server Portal経由の接続は、Origin専用のService TokenとPortalトークンの両方がそろったときだけ受け付ける）。インフラ管理用の認証情報は別に扱う。[GitHub IdP連携](https://developers.cloudflare.com/cloudflare-one/integrations/identity-providers/github/)
- PDFの登録・差し替えは管理APIの本人認証・同一オリジン検査・専用ヘッダーを必須とする。本文は `application/pdf` のバイナリ、`X-My-Library-Metadata` はJSONを `encodeURIComponent` で符号化した登録情報。受信したバイト数とPDFの先頭・末尾・相互参照先を確認してから保存する。PDF全体の構文や表示可否までは判定しない。
- HTML資料のURLからは信頼できる閲覧画面を返し、資料本文を隔離された表示領域で実行する設計を基本とする。スクリプトは自動で実行するが、通信・WebRTC・動的実行・難読化・入れ子フレームを使う資料は、本人が資料を信頼して操作を有効にするまで止める。主要ブラウザがCSPの`webrtc`指定を強制しないため、資料のスクリプトより先に差し込むスクリプトでWebRTCを無効化し、入れ子フレームを挿入直後に除去する。同一オリジン権限は付与しない。CSP（コンテンツセキュリティポリシー）で資料の外部接続や外部資源の読み込みを制限する。管理API側でも資料からのリクエストで本人の権限を行使できないようにする。[sandbox](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy/sandbox)・[connect-src](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy/connect-src)

## 構成の管理とデプロイ

Gitで管理するのはWorker共通の設定とD1のマイグレーション。各Workerの本番設定は、Wranglerのひな形と非公開のAccess設定から生成する。Accessの対象・認証方式・許可ルールもリポジトリに定義し、小さなスクリプトでCloudflare公式APIに反映する。再実行では既存設定を照合し、シークレットの値はコミットしない。[Wrangler設定](https://developers.cloudflare.com/workers/wrangler/configuration/)・[WorkersのAccess保護](https://developers.cloudflare.com/workers/configuration/cloudflare-access/)

ローカルプロトタイプで主要操作を確認し、Wranglerのローカル環境でR2・D1との接続とE2Eテストを行う。本番は3つのホストのAccess設定を先に適用する。保護を確認できるまでデプロイを進めず、プレビューURLなどに未保護の入口を残さない。デプロイ後に本番で認証と非公開性を再確認する。PDFの登録・更新は管理画面で行う。

## 実装時の判断と未検証事項

- **実装時に決めること**　具体的なホスト名、APIのパス、D1のテーブル定義・検索クエリ、R2のキー、画面配置、テストツール。初期版の技術選定に追加の判断待ちはない。
- **実装時に検証すること**　JavaScriptを有効にした資料の隔離。通信APIに加え、外部画像・フォーム・画面遷移を通じた送信と、本人のログイン中の管理操作を対象にする。Mac・iPhoneで防止を確認できない経路が残れば、隔離方法を見直してからデプロイする。
- **本番で検証すること**　3つのホストそれぞれの認証、iPhoneのホーム画面起動、トークンの権限、未認証アクセスの拒否、R2の非公開性。これらの結果は初期版の受け入れ時に記録する。
