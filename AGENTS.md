# AGENTS.md

My Library（個人専用・非公開の HTML 資料書庫。Cloudflare Workers・R2・D1・Access）を保守するエージェント向けの指示です。構成・MCP 仕様・運用手順は [README.md](README.md)、要件とスコープは [docs/requirements.md](docs/requirements.md) と [docs/software-requirements.md](docs/software-requirements.md) にあります。

## 検証

[変更箇所とテストの対応](README.md#変更箇所とテストの対応)から実装とテストを探せます。個別実行の例は `npm run test:unit -- db-search.test.ts` と `npm run test:e2e -- upload.spec.ts` です。

- コード変更後は `npm run check`（アセット生成・型チェック・単体テスト）を実行する。認証・既読フォーム・Viewer の隔離など、ブラウザーや Worker を通る変更では `npm test`（E2E を含む）を実行する。
- セキュリティと設計の不変条件はテストが強制する。`test/unit/repo-invariants.test.ts`（INV-01〜08）と、`auth-and-security`・`html`・`db-consistency`・`mcp`・`admin-api` の各テストが該当する。テストが落ちたらコードを直す。
- 不変条件のテストや期待値（MCP ツール一覧、依存の許可リスト、上流由来ファイルの一覧など）を変えることは、不変条件そのものの変更にあたる。ユーザーの承認なしに変えない。
- 不変条件のチェックを追加・変更したら、`scripts/check-invariant-mutations.mjs` に対応する変異を加え、`npm run test:mutations` で違反を検出できることを確かめる。
- テストの緩和、型や lint の抑制、エラーを握りつぶすフォールバックでチェックを通さない。

## テストでは守れない判断

- 隔離の本体は iframe sandbox と二層 CSP である。`documentRequiresScriptConsent` とスクリプトガードは抜け道のある補助策なので、資料を動かすために隔離側を弱めない。
- MCP に削除・ゴミ箱操作・一般公開・権限変更・インフラ管理のツールを追加しない。削除は管理画面のゴミ箱経由に限り、一括の完全削除 UI は設けない。
- R2 バケットで `r2.dev` やカスタムドメインを有効にしない。
- スコープ外の機能（docs/requirements.md「今は扱わないこと」）や、Durable Objects・外部 DB・フロントエンドフレームワークを持ち込まない。
- 旧登録用 CLI と `/api/ingest/*` は廃止済み。AI からの登録・更新は MCP に限る。管理画面からの HTML アップロード・差し替えも維持する。

## 秘密情報と本番環境

- `.env*`・`.dev.vars`・`config/*.local.json`・`config/*.secret.json`・`wrangler.production.jsonc`・`docs/*.local.md`・`backups/` は読まない。内容をログに出さず、コミットしない。
- 本番デプロイ、本番 D1 マイグレーション、Access・MCP Portal の設定変更、`verify:prod`、`backup` は、ユーザーが明示的に依頼したときだけ実行する。新しいホストや Access 構成を変えるときは、Access を適用して保護を確認してから Worker をデプロイする。
- Git 管理する `wrangler.jsonc` はローカル開発と本番設定生成のテンプレート。実値は書かず、本番用の設定は `npm run configure:workers` で生成する。秘密値には Workers Secrets を使う。
- 本番での作業記録は [確認項目](docs/verification-checklist.md) に沿って非公開の場所に残す。共有する手順書・テスト・画像には個人情報や実環境の識別子を含めない。

## 規約

- ドキュメント・UI 文言・ユーザー向けエラーメッセージは日本語、コードの識別子とコメントは英語で書く。
- `src/generated/` は `npm run build:assets` の生成物なので、手で編集しない。
- HTML共有くん（Apache License 2.0）由来のファイルを改変したら、先頭の著作権表示と改変通知を更新する。上流から新しく取り込むファイルは `repo-invariants.test.ts` の `UPSTREAM_DERIVED` に加える。
- 要件・ドキュメント・テスト・コードが食い違う場合は、根拠から意図された挙動を判断し、不整合を報告する。
