# Cloudflare MCP Server Portal 運用・認証情報更新ガイド

複数の自作 MCP サーバーを共通入口（`https://mcp.example.com/mcp`）へ集約し、認証・認可・ツール公開制御・監査を一元管理するための運用手順書です。

---

## 初回セットアップ

[My Library の本番環境](../README.md#本番構築とデプロイ) が動作し、本人が MCP Worker に OAuth で接続できてから進めます。Portal は任意です。以下のホスト名・保管庫名は自分のものに置き換えます。

1. [Portal のひな形](../config/mcp-portal.example.json) を `config/mcp-portal.local.json` にコピーします。Access と同じ `accountId`、`teamDomain`、`ownerEmail` を設定し、`zoneName`、`portal.hostname`、`servers[0].hostname`（MCP Worker の `/mcp` URL）を指定します。使わないクライアントは `localAgentServiceTokens` と `allowedLocalAgentTokens` の両方から外します。
2. `CLOUDFLARE_API_TOKEN` を環境変数で渡し、まず DNS と Service Token だけを設定します。既存の DNS レコードと変更予定を確認してから適用してください。

   ```bash
   npm run portal:apply -- --tokens-and-dns-only --dry-run
   npm run portal:apply -- --tokens-and-dns-only --created-tokens-out config/mcp-portal-tokens.secret.json
   ```

   > **オプションを渡すときは `npm run portal:apply` の後ろに `--` を挟んでください。** npm が受け取った `--dry-run` や `--tokens-and-dns-only` を環境変数から検出した場合、適用前に停止します。スクリプトに届いた引数に誤記、値の指定漏れ、空の値があれば、Cloudflare に接続する前に停止します。`npm run portal:apply -- --help` で使えるオプションを確認できます。

3. 新規トークンを安全に保管します。出力の `summary.tokens.origins` から `serverId` が `my-library` の項目を選び、`id` を Access 設定の `mcpOriginPortalServiceTokenId` に、`clientId` を `workers.mcpPortalServiceTokenClientId` に転記します。Client Secret は設定ファイルに入れません。
4. `npm run access:apply -- --dry-run` で確認後、`npm run access:apply` で MCP の Access アプリに Origin 用 Service Token を追加します。保護と各 AUD を確認し、必要なら `workers` の各 AUD を更新してから `npm run deploy:mcp` で Worker に反映します。
5. Origin 用トークンの Client ID と Secret に加え、別途生成したランダムな 256 ビットの Portal 用トークンを用意します。パスワード管理ツールからそれぞれ `MY_LIBRARY_ORIGIN_ST_CLIENT_ID`、`MY_LIBRARY_ORIGIN_ST_CLIENT_SECRET`、`MY_LIBRARY_MCP_PORTAL_TOKEN` に読み込んでから、同じ Portal 用トークンを Worker と Portal の両方に設定します。

   ```bash
   : "${MY_LIBRARY_ORIGIN_ST_CLIENT_ID:?}" "${MY_LIBRARY_ORIGIN_ST_CLIENT_SECRET:?}" "${MY_LIBRARY_MCP_PORTAL_TOKEN:?}"
   printf '%s' "$MY_LIBRARY_MCP_PORTAL_TOKEN" | npx wrangler secret put MCP_PORTAL_TOKEN --config src/workers/mcp/wrangler.production.jsonc
   npm run portal:apply -- --dry-run
   npm run portal:apply
   ```

6. `summary.sync` の `my-library` が `status: ready` になったことを確認し、[クライアントを接続](#3-ai-クライアント別の接続設定) します。作業用の環境変数を解除し、トークンの一時ファイルは保管を確認してから削除します。

## 1. 全体構成

```text
[Codex / Claude Code / Antigravity]           [ChatGPT / claude.ai / Claude Desktop]
   │ Streamable HTTP                             │ Streamable HTTP + Managed OAuth
   │ CF-Access-Client-Id / Secret (クライアント別ST)  │ (DCR + GitHub SSO, 本人メール限定)
   └───────────────────────┬─────────────────────┘
                           ▼
     [Cloudflare MCP Server Portal: https://mcp.example.com/mcp]
       ├─ DNS: mcp.example.com (Proxied CNAME -> gateway.agents.cloudflare.com)
       ├─ Portal Access App (type="mcp_portal"):
       │    1. Allow: 本人メール + GitHub SSO (Managed OAuth, 336h)
       │    2. Service Auth: 許可済みローカルエージェント用 Service Token のみ
       ├─ MCP Server Access App (type="mcp", id="my-library"):
       │    1. Allow: 本人メール + GitHub SSO
       │    2. Service Auth: 対象サーバー利用許可ローカルエージェント用 Service Token のみ
       └─ Portal -> Origin マッピング: on_behalf=false, auth_type="bearer"
                           │
                           │ CF-Access-Client-Id / Secret (Origin専用ST)
                           │ + X-MCP-Portal-Token (Workers Secret)
                           ▼
     [My Library MCP Worker: https://my-library-mcp.<subdomain>.workers.dev/mcp]
       ├─ Edge Access: Origin専用STの Service Auth（初期設定では直結 OAuth も許可）
       └─ Worker 二重検証: RS256 JWKS (aud=MCP_ACCESS_AUD, common_name=Origin ST Client ID)
                           AND timingSafeEqual(X-MCP-Portal-Token, MCP_PORTAL_TOKEN)
```

### セキュリティ境界の要点

- **認証情報の完全分離**: ローカルエージェント用 Service Token（`mcp-portal-codex` / `mcp-portal-claude-code` / `mcp-portal-antigravity`）と Portal→Origin 専用 Service Token（`mcp-portal-origin-my-library`）は別トークンです。設定ファイルで両者に同じ名前を指定すると、`portal:apply` は適用前に停止します。ローカル用トークンを Origin URL へ直送しても Cloudflare エッジと Worker の両方で `403` 拒否されます。
- **Admin / Viewer の非影響**: `my-library-admin` と `my-library-view` は Service Token を一切許可せず、本人メール＋GitHub SSO のみを維持します。
- **ツール名前空間**: Portal 経由のツール名は `{server_id}_{tool_name}` になります（`my-library_publish_html`, `my-library_search_documents`, `my-library_get_document`, `my-library_update_document`, `my-library_edit_document`）。

---

## 2. シークレット管理

以下は 1Password を使う場合の例です。自分のパスワード管理ツールや項目名に合わせてください。

| シークレット | 保管先 | 用途 |
| --- | --- | --- |
| `mcp-portal-codex`（Client ID / Secret） | 1Password+ `~/.codex/config.toml`（`0600`） | Codex から `mcp.example.com` への認証 |
| `mcp-portal-claude-code`（Client ID / Secret） | 1Password+ `~/.claude.json`（`0600`） | Claude Code から `mcp.example.com` への認証 |
| `mcp-portal-antigravity`（Client ID / Secret） | 1Password+ `~/.gemini/config/mcp_config.json`（`0600`） | Antigravity（`mcp-remote`）から `mcp.example.com` への認証 |
| `mcp-portal-origin-my-library`（Client ID / Secret） | 1Password + Cloudflare MCP Portals（暗号化保存） | Portal → `my-library-mcp` Origin 間の Access 認証 |
| `MCP_PORTAL_TOKEN`（256-bit ランダム値） | 1Password + Cloudflare Workers Secret（`wrangler secret put`）+ MCP Portals（暗号化保存） | Portal → `my-library-mcp` Origin 間の第二要素認証 |

> **Service Token 作成時の `--created-tokens-out` は必須**: Cloudflare は `client_secret` を作成時に 1 度しか返さないため、`portal:apply` は新しい Service Token を作る場合に `--created-tokens-out <path>` がないと作成前に停止します。シークレットは 1 本作成するたびに指定ファイルへ書き込まれるので、後続の処理が失敗しても失われません。既存ファイルの上書きは拒否されます。
>
> **初回作成時の一時ファイル後片付け**: `apply-mcp-portal.mjs --created-tokens-out` で出力した `config/*.secret.json` は `0600` かつ `.gitignore` 済みですが、1Password への転記と各クライアントの設定ファイルへの反映が終わったら速やかに削除してください。

---

## 3. AI クライアント別の接続設定

ローカルエージェント（Codex / Claude Code / Antigravity）は、クライアント専用の Service Token の値を各クライアントの設定ファイルへ直接書きます。GUI から起動したアプリにはシェルの環境変数が渡らないため、環境変数経由では CLI と GUI の両方で確実に動かせません。

- 各クライアントに発行したトークンの `client_id` と `client_secret` を使います。Origin 専用のトークンをクライアントに設定しないでください。
- 設定ファイルには値が平文で残るため、権限を `0600` にし、リポジトリや同期フォルダへコピーしないでください。端末紛失・漏洩時は [5-1](#5-1-緊急失効端末紛失漏洩時) の手順で該当トークンを失効させます。
- 旧 URL（`https://my-library-mcp.<subdomain>.workers.dev/mcp`）の `my-library` 登録が残っていると同じツールが 2 重に表示されるため、`portal` の登録時に削除します。

### 3-1. Codex（CLI / IDE / デスクトップアプリ）— Service Token

`~/.codex/config.toml` に以下を追記し、`chmod 600 ~/.codex/config.toml` を実行します。`<...>` は 1Password の値に置き換えます。

```toml
[mcp_servers.portal]
url = "https://mcp.example.com/mcp"

[mcp_servers.portal.http_headers]
"CF-Access-Client-Id" = "<Codex 用 client_id>"
"CF-Access-Client-Secret" = "<Codex 用 client_secret>"
```

- 確認: `codex mcp list` に `portal` が `enabled` で表示されます。`Auth` 列の `Not logged in` は OAuth を使わないためで、問題ありません。
- 起動直後のセッションでは MCP の接続完了前にツールを呼んで失敗することがあります。その場合はもう一度呼び出します。

### 3-2. Claude Code（CLI）— Service Token

1Password CLI（`op`）を使う例です。`<vault>` と `<item>` を置き換えてください。値は `~/.claude.json` に保存されます。

```bash
claude mcp add --transport http --scope user portal https://mcp.example.com/mcp \
  --header "CF-Access-Client-Id: $(op read 'op://<vault>/<item>/client_id')" \
  --header "CF-Access-Client-Secret: $(op read 'op://<vault>/<item>/client_secret')"
```

- 旧登録の削除: `claude mcp remove my-library -s user`（プロジェクト単位で登録していた場合は、そのディレクトリで `-s local`）。
- 確認: `claude mcp list` で `portal: https://mcp.example.com/mcp (HTTP) - ✔ Connected` と表示されます。`claude mcp get portal` はヘッダの値を表示するため、画面共有中やログ取得中は使わないでください。

### 3-3. Antigravity — Service Token（`mcp-remote` ブリッジ）

`~/.gemini/config/mcp_config.json` に追加し、`chmod 600 ~/.gemini/config/mcp_config.json` を実行してから Antigravity を再起動します。`args` の `${...}` は `mcp-remote` が同じエントリの `env` の値で置き換えます。

```json
{
  "mcpServers": {
    "portal": {
      "command": "/opt/homebrew/bin/npx",
      "args": [
        "-y", "mcp-remote",
        "https://mcp.example.com/mcp",
        "--transport", "http-only",
        "--header", "CF-Access-Client-Id:${CF_MCP_AGY_CLIENT_ID}",
        "--header", "CF-Access-Client-Secret:${CF_MCP_AGY_CLIENT_SECRET}"
      ],
      "env": {
        "PATH": "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
        "CF_MCP_AGY_CLIENT_ID": "<Antigravity 用 client_id>",
        "CF_MCP_AGY_CLIENT_SECRET": "<Antigravity 用 client_secret>"
      }
    }
  }
}
```

### 3-4. ChatGPT / claude.ai / Claude Desktop — Managed OAuth + GitHub SSO

1. **ChatGPT**: Settings → Apps & Connectors → Add Custom MCP
   - **MCP Server URL**: `https://mcp.example.com/mcp`
   - **Authentication**: **OAuth**（Client ID / Secret 入力不要。DCR + PKCE S256 を自動検出）
2. **claude.ai / Claude Desktop**: Settings → Connectors → Add custom connector
   - **Remote MCP server URL**: `https://mcp.example.com/mcp`
3. 表示された GitHub SSO 画面で本人アカウント（`OWNER_EMAIL`）にて認証します。

### 3-5. 手元の HTML を登録する共通スキル

Codex と Claude Code で [my-library スキル](../.agents/skills/my-library/SKILL.md) を使うと、手元の HTML をパスで指定できます。補助スクリプトが原本を読み、Portal の `my-library_publish_html` に全文を転送します。AI が本文を生成し直す必要はありません。成功時にスクリプトが返すのは資料 ID、新規作成の有無、本人用の閲覧 URL です。

#### スキルを導入する

[Portal の接続設定](#3-ai-クライアント別の接続設定) を済ませ、次のツールを用意します。両クライアントから `node` と `op` を実行できるようにしてください。

- Node.js（[Skills CLI](https://github.com/vercel-labs/skills) と本体の両方に対応する 22.20 以降の 22 系、または 24.11 以上）と npm
- `op inject --strict` に対応した 1Password CLI

本体リポジトリの `main` から `my-library` だけをユーザー単位で導入します。手動コピーから移行する場合も同じコマンドを使います。既存の同名スキルは上書きされるため、独自の変更があれば先に退避してください。

```sh
npx skills@latest add keimvm/my-library --skill my-library -g -a codex claude-code --symlink
```

Codex は `~/.agents/skills/my-library/` を使い、Claude Code は同じ場所をシンボリックリンクで参照します。`main` への反映前に試す場合は、リポジトリのルートで上の `keimvm/my-library` を `.` に置き換えて実行します。

#### スキルの接続設定（初回のみ）

手動コピー時の接続設定はそのまま使えます。初めて設定する場合は、次のコマンドで保存先を作ります。

```sh
mkdir -p ~/.config/my-library/skills
```

1. `~/.config/my-library/skills/codex.json` に自分の接続先と 1Password のフィールド参照を指定します。Portal は末尾が `/mcp` の URL、Viewer は末尾に `/` のないオリジンです。

   ```json
   {
     "portalUrl": "https://mcp.example.com/mcp",
     "viewerOrigin": "https://my-library-view.example.workers.dev",
     "clientId": "op://Personal/mcp-portal-codex/client_id",
     "clientSecret": "op://Personal/mcp-portal-codex/client_secret"
   }
   ```

2. 同じディレクトリに `claude-code.json` を作成し、両方の参照を Claude Code 専用のものに変えます。設定ファイルにはトークンの実値や Origin 用の認証情報を書かず、権限を `0600` にします。スクリプトは指定したクライアントの設定だけを `op inject` で解決します。認証に失敗した場合は 1Password のロック、CLI 連携、参照先を確認してください。

#### 登録を確認してから切り替える

1. 両クライアントの新しいセッションで、それぞれ別のサンプルを「my-library スキルでこの HTML を My Library の『技術調査』に登録して」と依頼します。必要に応じて 1Password の認証を行います。返された URL を本人のブラウザーで開き、プロジェクトと内容を確認します。
2. 両方で成功してから、以下の値を既存の配列に追加します。配列がなければ作成します。接続名が `portal` 以外の場合は読み替えます。

   | ファイル | 追加先 | 追加する値 |
   | --- | --- | --- |
   | `~/.codex/config.toml` | `[mcp_servers.portal]` の `disabled_tools` | `"my-library_publish_html"` |
   | `~/.claude/settings.json` | `permissions.deny` | `"mcp__portal__my-library_publish_html"` |

3. それぞれ新しいセッションで「この HTML を My Library の『技術調査』に登録して」と頼みます。スキルが選ばれ、本文を表示せずに登録できることを確認します。検索・取得・更新・部分修正は引き続き直接使えます。Web 版 AI の新規登録も維持するため、Portal 側のツール設定は変更しません。
4. 切り替えを戻す場合は追加した値だけを配列から外し、セッションを開き直します。

#### スキルを更新する

GitHub から導入した `my-library` だけを更新するには、次のコマンドを実行して新しいセッションを開きます。手元の `.` から試した場合は、`main` への反映後に一度、上の `keimvm/my-library` を指定した導入コマンドを実行してください。

```sh
npx skills@latest update my-library -g
```

#### 通信が切れたとき

スクリプトは通信障害時に一度だけ同じ登録内容を再送します。登録後に応答だけを受け取れなかった場合は、同じ資料の URL が返ります。手動でやり直す場合も、元のコマンドの UUID、ファイル内容、メタデータを維持してください。新しい UUID で送ると別の資料が作成されます。

---

## 4. 新しい自作 MCP サーバーを追加する手順

1. `config/mcp-portal.local.json` の `servers` 配列に 1 エントリ追加します（`id` はハイフンのみ使用、`_` は不可）。
   - **Access + 専用トークンの二重防御にする場合**: `originServiceTokenName` と `portalTokenEnv` を指定し、新 MCP Worker 側でも同じ検証（または `src/shared/auth.ts` 相当）を実装します。
   - **単純な Bearer Token 認証の MCP の場合**: `authType: "bearer"` と `bearerTokenEnv` を指定します。
   - **ツールを最小公開（Allowlist）にしたい場合**: `defaultDisabled: true` と `updatedTools: [{ name: "...", enabled: true }]` を指定します。
   - **利用できるローカルエージェントを絞るには**、`allowedLocalAgentTokens` に許可するトークン名だけを配列で列挙します。省略または `null` では `localAgentServiceTokens` の全クライアントを許可し、空の配列 `[]` ではどれも許可しません。

   `localAgentServiceTokens`、`allowedLocalAgentTokens`、`updatedTools`、`updatedPrompts` の値には配列を使います。`onBehalf`、`defaultDisabled`、`secureWebGateway` には JSON の真偽値を使います。`null` は省略と同じ扱いです。文字列の `"false"` など型が異なる値を指定すると、適用前に停止します。

2. 新しいサーバーの認証情報を設定した環境変数を用意し、変更予定を確認してから適用します。

```bash
npm run portal:apply -- --config config/mcp-portal.local.json --dry-run
npm run portal:apply -- --config config/mcp-portal.local.json \
  --created-tokens-out config/mcp-portal-new-tokens.secret.json  # 新しい Service Token を作る場合のみ必要
```

> 既存サーバーの `hostname` / `authType` は更新 API で変更できないため、`portal:apply` は差分を検出するとエラーで停止します。変更する場合は Portal から該当サーバーを外して削除・再作成するか、新しい `id` で登録してください。

全 AI クライアント側の設定変更は不要です（既存の `https://mcp.example.com/mcp` へ自動的に統合されます）。

---

## 5. 認証情報の更新（ローテーション）と緊急失効手順

### 5-1. 緊急失効（端末紛失・漏洩時）

該当クライアントの Service Token だけを即座に無効化します（他クライアントや ChatGPT への影響なし）。

- **Dashboard**: Zero Trust → Access controls → Service credentials → Service Tokens → 対象トークン → **Disable**（または Revoke）
- **API**:
  ```bash
  curl -X PUT "https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/access/service_tokens/${TOKEN_ID}" \
    -H "Authorization: Bearer ${CLOUDFLARE_API_TOKEN}" \
    -H "Content-Type: application/json" \
    --data '{"name":"mcp-portal-codex","duration":"8760h","enabled":false}'
  ```

### 5-2. ローカルエージェント Service Token の無停止ローテーション（年 1 回推奨）

1. Zero Trust Dashboard（または `POST /accounts/{account_id}/access/service_tokens/{id}/rotate`）で対象トークンを Rotate します（旧シークレットに猶予期間 `previous_client_secret_expires_at` を設定可能）。
2. 新しい `client_secret` を 1Password と該当クライアントの設定ファイル（[3 節](#3-ai-クライアント別の接続設定)）へ反映し、疎通を確認します（Claude Code は `claude mcp remove portal -s user` の後に 3-2 のコマンドで再登録）。
3. 確認後、旧シークレットの期限を即時失効させます。

### 5-3. Portal → Origin 認証情報（`mcp-portal-origin-my-library` / `MCP_PORTAL_TOKEN`）の更新

#### `MCP_PORTAL_TOKEN` の更新

> **短時間の停止が発生します**: Worker が受け付ける `MCP_PORTAL_TOKEN` は 1 つだけです。手順 2（Worker Secret 更新）から手順 3（Portal 側の更新）が終わるまでの間、Portal は旧トークンを送るため Portal 経由の MCP 呼び出しはすべて `403 Invalid portal origin token` になります。利用していない時間帯に、手順 2 と 3 を間を空けずに続けて実行してください（直結 OAuth を維持している移行期間中は `my-library-mcp.<subdomain>.workers.dev` への直接接続は影響を受けません）。

1. 新しい 256-bit ランダム値を生成して 1Password へ保存します。
2. `my-library-mcp` Worker の Secret を更新します。
   ```bash
   printf '%s' "$NEW_MCP_PORTAL_TOKEN" | npx wrangler secret put MCP_PORTAL_TOKEN --config src/workers/mcp/wrangler.production.jsonc
   ```
3. MCP Portal 側の `auth_credentials` を更新し、同期を確認します。
   ```bash
   # CLOUDFLARE_API_TOKEN と Origin 用の Client ID / Secret を環境変数に設定済みの状態で実行
   MY_LIBRARY_MCP_PORTAL_TOKEN="$NEW_MCP_PORTAL_TOKEN" \
   npm run portal:apply -- --config config/mcp-portal.local.json
   ```
4. `sync.my-library.status === "ready"` を確認します。

#### `mcp-portal-origin-my-library` Service Token の更新
1. Cloudflare API / Dashboard で `mcp-portal-origin-my-library` を Rotate（旧シークレットに数時間の猶予期間を設定）。
2. 新シークレットを 1Password に保存し、上記 3 の `portal:apply` を実行して Portal 側を更新・`status === "ready"` を確認。
3. 旧シークレットを失効させます。

---

## 6. 監査ログ・利用状況の確認

- **Dashboard**: Zero Trust → Access controls → MCP Portals → Portal または Server の「…」→ **Edit** → **Logs**
- **API（ツール呼び出し件数）**:
  ```bash
  curl "https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/access/ai-controls/mcp/analytics/portals/personal/tool-calls/timeseries?granularity=daily&days=30&response_status=all" \
    -H "Authorization: Bearer ${CLOUDFLARE_API_TOKEN}"
  ```

---

## 7. 直結 OAuth の無効化

必要なクライアントが Portal 経由で利用できることを確認してから、接続を Portal に限定できます。

1. Access 設定の 2 つの Origin 用 ID を維持したまま `mcpAllowDirectOwnerOAuth` を `false` に変更し、`npm run deploy:mcp` で Worker に反映します。
2. `npm run access:apply -- --dry-run` で内容を確認後、`npm run access:apply` を実行して Access の許可を Origin 専用 Service Token に限定します。
3. 以下で検証します。
   ```bash
   npm run verify:prod -- \
     --admin "https://library.example.com" \
     --viewer "https://my-library-view.<subdomain>.workers.dev" \
     --mcp "https://my-library-mcp.<subdomain>.workers.dev" \
     --skip-mcp-oauth-discovery \
     --portal "https://mcp.example.com"
   ```
