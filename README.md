# <img src="web/icons/icon-192.png" width="34" alt="" align="absmiddle"> My Library

**AI が作った HTML と手元の PDF を、自分だけの書庫に。**

ChatGPT や Claude に作ってもらった比較表や旅程を、チャットから直接保存。Mac や iPhone で本文を検索でき、計算やグラフの切り替えもそのまま使えます。My Library は自分の Cloudflare 環境に設置し、本人だけが閲覧できる書庫です。

[使い方](#使い方) · [AI 連携](#ai-から登録する) · [手元で試す](#ローカルで試す) · [構成図](#システム構成) · [開発とテスト](#ローカル開発とテスト) · [運用](#設定と運用)

![「今日」「昨日」「先週」の見出しごとに、資料のカードを更新順に並べた資料一覧](docs/images/overview.png)

## 使い方

資料一覧には新しい順に資料が並びます。オレンジの矢印は未読、星はお気に入りの印です。カードを選ぶと、広い画面では左に一覧を残して右に本文が開きます。スマートフォンでは本文が画面いっぱいに開きます。「戻る」を押すと、読んでいたカードに戻れます。

**コーヒーを 2 杯淹れるなら、豆は何グラム？**　[サンプルの分量早見表](docs/examples/coffee.html) で試してみましょう。

サンプルだけ試すなら、リンク先から `coffee.html` をダウンロードしてブラウザーで開きます。書庫への登録も試す場合は、先に [ローカル環境を起動](#ローカルで試す) してください。

1. **登録する**　一覧の右上の「＋」から `docs/examples/coffee.html` を選び、プロジェクト名に「おうちコーヒー」と入力して「登録する」を押します。
2. **開いて使う**　登録すると資料が開きます。「2 杯」を選ぶと、豆が **30 g**、お湯が **480 ml** に変わります。読み終えたら「既読にする」（iPhone は「既読にして戻る」）を押します。ほかに未読があるときは「既読にして次へ」に変わり、押すと次の未読が開きます。
3. **更新する**　資料のバー（Mac は上、iPhone は下）の「…」→「HTMLを差し替え…」を選ぶと、同じ URL のまま更新できます。前の版も残したい場合は、先に「HTMLをダウンロード」で保存します。

管理画面で登録・差し替えできる HTML は UTF-8 です。原本をダウンロードすると、先頭の BOM の有無や改行コードも含めて選択したファイルと一致します。UTF-8 として読み取れないファイルは送信前にお知らせします。

<p align="center">
  <img src="docs/images/phone-dark.png" width="192" alt="スマートフォンのダーク表示で、日付ごとに並ぶカードと画面下の絞り込み・検索">
  <img src="docs/images/upload.png" width="210" alt="登録画面で coffee.html を選び、プロジェクト名と任意の概要・タグを入力したところ">
  <img src="docs/images/recipe.png" width="192" alt="閲覧画面で 2 杯を選ぶと、豆 30 g、お湯 480 ml と表示される">
  <img src="docs/images/menu.png" width="192" alt="iPhone のダーク表示で、資料の情報、差し替え、ダウンロードを選べるメニューを開いたところ">
</p>

### PDF を保存して読む

「＋」で PDF を選び、プロジェクトとタイトルを確認して「登録する」を押します。Mac では一覧にファイルをドロップできます（資料の上に直接落とすと登録できません）。PDF は 50 MiB までです。タイトルにはファイル名が入ります。概要やタグも追加すると後で検索できます。

一覧の「PDF」付きのカードを押し、「PDF を開く」を選ぶとブラウザーの PDF ビューアで開きます。Mac では新しいタブに開きます（Chrome にアプリとしてインストールしているときは、アプリのウィンドウで開くことがあります）。iPhone ではブラウザーの「戻る」でこの表示に、もう一度「戻る」で一覧に戻ります。PDF は管理画面と同じホストから開くので、閲覧用ホストに接続できないネットワークでも読めます。iPhone や iPad のホーム画面から起動した場合だけは閲覧用ホストで開き、左上の「×」で閉じます。このとき、もう一度ログインを求められることがあります。

開くだけでは既読になりません。読み終えたら、資料のバーに戻って「既読にして次へ」を押します。「…」から原本をダウンロードしたり、別の PDF に差し替えたりできます。差し替えると URL とお気に入りを保ったまま未読に戻ります。

PDF はタイトル・概要・タグ・プロジェクト名で検索できます。本文検索、AI への質問、MCP 操作は HTML のみです。

### HTML のタイトルを忘れても、本文から探せる

スマートフォンでは一覧の右下の虫眼鏡を押します。検索欄に「**蒸らす**」と入力してみてください。本文の該当箇所が前後の文と一緒に表示されます。パソコンでは <kbd>/</kbd> で検索欄に移れます。「未読」から検索しても既読の資料が見つかります。検索語を消すと元の一覧に戻ります。

![「蒸らす」で検索し、分量早見表の本文「30 秒蒸らす」が一覧に、資料がその右に表示された結果](docs/images/find.png)

- **一覧と本文が並んでいるとき**は、「戻る」の隣の「☰」で一覧を折りたたむと、本文を広く読めます。もう一度押すと一覧が戻ります。
- **まとめて読みたいとき**は、「お気に入り」の隣のメニューからプロジェクトやタグを選びます。そのまま「既読にして次へ」を押していくと、そのプロジェクトの未読を読み切れます。一覧を「プロジェクト別」に並べることもできます。
- **概要の続きやすべてのタグを見たいとき**は、カードや資料のバーの「…」から「資料の情報」を開きます。別の資料の情報を見ても、読んでいた資料はそのままです。
- **iPhone で前後の資料に移るとき**は、画面下の「…」から「前の資料」「次の資料」を選びます。端末を回転しても同じ資料を読み続けられます。
- **あとで読みたいとき**は、別の資料へ移れば未読のままです。星を付けた資料は、別の端末でも「お気に入り」から開けます。
- **資料を整理するとき**は、Mac ではカードを右クリック、iPhone では長押しします。iPhone では、カードを右へ払って現れるボタンでも既読と未読を切り替えられます。
- **間違えたとき**は、通知の「元に戻す」か <kbd>⌘</kbd><kbd>Z</kbd> で順に戻せます。
- **背景の動きを止めたいとき**は、一覧の右上の「設定とゴミ箱」で「背景の動き」をオフにします。ライト・ダークの切り替えもここにあります。
- **他のサイトと連携しているとき**は、左側のナビゲーションか、狭い画面では資料一覧の左上のアイコンからサイトを切り替えます。「設定とゴミ箱」の「配色を自動にする」をオンにすると端末の明暗に合わせます。配色を変えても入力中の内容や読んでいる位置は残ります。資料本文の配色は次に読み込む資料から変わります。
- **間違えて削除したとき**は、「設定とゴミ箱」から「ゴミ箱」を開くと元に戻せます。ゴミ箱に移してから 30 日が経過した資料は、日次処理で完全に削除されます。

Mac ではキーボードだけでも読み進められます。

| キー | 動作 |
| --- | --- |
| <kbd>←</kbd> <kbd>↑</kbd> <kbd>↓</kbd> <kbd>→</kbd> | 一覧で上下左右のカードへ移動 |
| <kbd>J</kbd> / <kbd>K</kbd> | 一覧では次 / 前のカードへ移動。閲覧中は次 / 前の資料を開く |
| <kbd>M</kbd> | 選択したカードを既読にする。閲覧中は次の未読へ進む |
| <kbd>S</kbd> | お気に入り |
| <kbd>F</kbd> | 一覧を折りたたむ / 表示する |
| <kbd>Enter</kbd> | 選択したカードを開く。閲覧中は資料の中へ移る（矢印やスペースで資料をスクロール。<kbd>Shift</kbd><kbd>Tab</kbd> で戻る） |
| <kbd>/</kbd> | 検索 |
| <kbd>Esc</kbd> | 一段戻る |

資料の中を押した後は、一覧か資料のバーの上でポインターを動かすと、これらのキーがまた使えます。

## AI から登録する

[自分の Cloudflare 環境を構築](#本番構築とデプロイ) し、[AI クライアントを接続](#ai-クライアント別の接続手順) すると、チャットから直接、資料を登録・更新できます。AI と書庫をつなぐ仕組みが MCP です。

> [!TIP]
> **HTML の作成には [html スキル](https://github.com/keimvm/skills/tree/main/skills/html) がおすすめです。**
> 作者が公開しているスキルで、メモや調査結果を、図解や表を使って PC・スマホで読める単一の HTML にまとめます。My Library に登録する資料づくりにそのまま使えます。
>
> ```bash
> npx skills@latest add keimvm/skills --skill html -g
> ```

**新しい資料を作る**

> ハンドドリップの分量早見表を作って。1 杯あたり豆 15 g、お湯 240 ml で、杯数を切り替えられるようにして。外部ファイル不要の HTML 1 枚にまとめて、My Library の「おうちコーヒー」に登録し、閲覧 URL を教えて。

**手元の HTML ファイルを登録する**

Codex と Claude Code では、`my-library` スキルを使って手元の HTML を原本のまま送れます。次のコマンドで本体リポジトリの `main` から導入します。

```bash
npx skills@latest add keimvm/my-library --skill my-library -g
```

初回は [スキルの接続設定](docs/mcp-portal-operations.md#3-5-手元の-html-を登録する共通スキル) を済ませてから、新しいセッションで依頼します。

> この HTML（report.html）を My Library の「技術調査」に登録して。

**同じ資料を直す**

> さっきの分量早見表に「4 杯」を追加して。新規登録せず、同じ URL の資料を更新して。

返ってくる URL は本人専用です。資料を更新するたびにアプリをデプロイする必要はありません。読む途中で疑問が浮かんだら、閲覧画面右上の吹き出しから [AI に質問](#資料について-ai-に質問する) できます。

> **資料を作るときのポイント**
>
> CSS・JavaScript・画像は HTML に埋め込みます。外部の画像や API に依存する資料は正しく動きません。ファイルは UTF-8 で保存してください。HTML の標準上限は管理画面と MCP のどちらも 5 MiB です。

## ローカルで試す

**Node.js と npm** があれば、Cloudflare アカウントや AI の接続設定なしで、登録・閲覧・検索を試せます。

Node.js は 22.18 以降の 22 系、または 24.11 以上を使います。以下は macOS / Linux 向けです。リポジトリをクローンするか、GitHub の「Code」→「Download ZIP」で取得して展開します。ターミナルを 3 つ開き、それぞれで `package.json` のあるフォルダーに移動してください。

**1. 管理画面を起動する**（ターミナル 1）

```bash
npm ci
npx playwright install chromium
npm run dev:migrate
npm run dev:admin
```

**2. 閲覧画面を起動する**（ターミナル 2）

ターミナル 1 に `Ready` と表示されたら、管理画面を起動したまま次を実行します。

```bash
npm run dev:viewer
```

**3. ログイン済みのブラウザーを開く**（ターミナル 3）

ターミナル 2 にも `Ready` と表示されたら、次のブロックをまとめて実行します。[テスト用のログイン処理](test/e2e/helpers.ts) を使い、管理画面と閲覧画面の両方にログインした Chromium を開きます。手動起動時は既定で管理画面のポート 8787 と閲覧画面のポート 8788 に接続するため、E2E 用の環境変数は不要です。

```bash
node --import tsx --input-type=module <<'JS'
import { chromium } from '@playwright/test';
import { ADMIN_ORIGIN, loginOwnerContext } from './test/e2e/helpers.ts';

const browser = await chromium.launch({ headless: false });
const context = await browser.newContext();
await loginOwnerContext(context);
const page = await context.newPage();
await page.goto(ADMIN_ORIGIN);
JS
```

ログイン処理は開発用の固定トークンを使います。起動したサーバーは外部に公開せず、自分の端末内で使ってください。

開いたウィンドウで [サンプルを登録](#使い方) します。通常のブラウザーで URL だけを開くと `Authentication required` になります。試し終えたらウィンドウを閉じ、各 Worker を <kbd>Ctrl</kbd> + <kbd>C</kbd> で停止します。資料はローカルの `.wrangler/shared-state` に残ります。

## システム構成

ブラウザーからアップロードした資料も、AI から登録した資料も、同じ書庫に入ります。本番では Cloudflare Access が各入口を保護し、各 Worker でも認証情報を検証します。

![ブラウザーは Admin と Viewer に、AI は MCP Server Portal を経て MCP Worker に接続。3 つの Worker は D1 と非公開の R2 を共有する](docs/images/architecture.svg)

- **登録・検索**　Admin は HTML と PDF、MCP は HTML を受け取ります。原本は非公開の R2 に、形式・タイトル・検索用データは D1 に保存します。
- **閲覧**　Viewer は資料 ID をもとに D1 から保存先を調べ、R2 の HTML を sandbox 付きの iframe に隔離して表示します。資料一覧の横に本文を出すときと、ホーム画面アプリでは、Admin が同じ HTML 閲覧処理を使います。PDF は認証後に原本を直接配信します。ブラウザーの管理画面から開いたときは Admin が、閲覧 URL とホーム画面アプリでは Viewer が配信します。
- **更新**　新しい原本を R2 に保存し、D1 の参照先を切り替えます。資料 ID が変わらないので、以前の URL から最新版を開けます。

<details>
<summary>各 Worker の役割と認証経路を詳しく見る</summary>

管理・閲覧・MCP の 3 つの Worker は別オリジンで動作し、[共通の処理](src/shared/) を利用します。HTML の隔離には iframe の sandbox と二層の CSP を使います。スクリプトの自動実行を止める判定は補助的なものです（[隔離設計](docs/software-stack.md)）。

Web の AI は OAuth と GitHub SSO、ローカルのエージェントはクライアント別の Service Token で Portal に接続します。Portal から MCP Worker への接続には、Origin 専用の Service Token と `X-MCP-Portal-Token` の両方を使います。

初回は MCP Worker に本人の OAuth で直接接続できます。複数のクライアントで共通の入口を使う場合は [MCP Server Portal](docs/mcp-portal-operations.md) を追加し、接続を確認してから直結を無効にできます。

| コンポーネント | パス / リソース | 役割 |
| --- | --- | --- |
| **管理用 Worker** | `src/workers/admin/` (`my-library-admin`) | 管理画面、プロジェクト別一覧、全文・タグ検索、未読/お気に入り同期、プロジェクト移動、HTML と PDF の登録・差し替え・ダウンロード、HTML の「AIに質問する…」、一覧の横での HTML の隔離表示（`/d/<id>?embed=1`。同じオリジンからの埋め込みだけを許可）、管理画面から開いた PDF の配信（`/d/<id>`）、ゴミ箱（移動・復元・タイトル確認つき完全削除）、日次 Cron Trigger による 30 日経過分の自動完全削除。iPhone のホーム画面から起動したときは、HTML を Viewer と同じ処理（`handleDocumentRequest`）で Admin オリジンの `/d/<id>` に表示（iOS は別オリジンを Safari View Controller で開くため）。PDF には戻る操作がないため、このときは「×」で閉じられる Viewer オリジンで開く |
| **閲覧用 Worker** | `src/workers/viewer/` (`my-library-view`) | `/d/<id>` で PDF を直接配信し、HTML を隔離表示。HTML のスクリプトは自動で実行し、通信・WebRTC・動的実行・難読化・入れ子フレームを使う資料だけスクリプト無効で開いて右上の稲妻アイコン（質問アイコンの左隣）で有効化（その表示中のみ、押すとアイコンは消える）。既読ボタン左隣の質問アイコンで ChatGPT・Gemini・Claude から質問先を選択（ゴミ箱内の資料では非表示）。「既読にして戻る」（`POST /d/<id>/read`、同一オリジンのみ受付）で表示した版を既読にして一覧に戻る。開くだけでは未読のまま。ゴミ箱内の資料は既読ボタンの代わりに「ゴミ箱」表示を出して読み取り専用でプレビュー |
| **MCP Worker** | `src/workers/mcp/` (`my-library-mcp`) | ステートレスなリモート MCP サーバー（`agents/mcp/server` の `createMcpHandler` + `@modelcontextprotocol/server` v2 + `zod` v4 + Streamable HTTP）。5 ツール＋設計ガイド 1 リソースを提供し、Rate Limiting と Access JWT 検証を強制 |
| **D1** | `migrations/0001_initial.sql` 〜 `0012_document_pages.sql` | プロジェクト、資料メタデータ（`format` / `summary` / `tags_json` / `source`）、タグ索引（`document_tags`）、NFKC 正規化済み検索索引、状態同期、一覧の変更番号、ゴミ箱（`deleted_at`）、冪等性キー、R2 後片付けキュー |
| **R2** | `my-library-documents`（非公開） | バージョン付き不変キー（末尾は `.html` または `.pdf`）で原本を保存。`r2.dev` 公開配信・カスタムドメインはいずれも無効 |
| **Cloudflare Access** | `config/access.example.json`, `scripts/apply-access.mjs` | Admin・Viewer は本人 GitHub SSO、MCP は本人 GitHub SSO + Managed OAuth（DCR 有効）の計 3 アプリ |
| **MCP Server Portal** | `config/mcp-portal.example.json`, `scripts/apply-mcp-portal.mjs` | AI クライアントの共通入口 `https://mcp.example.com/mcp`。Portal 用 Access アプリ（本人 GitHub SSO + Managed OAuth / DCR + ローカルエージェント用 Service Token）、上流 MCP サーバー `my-library`、Origin 専用 Service Token、DNS CNAME を管理 |

</details>

## 設定と運用

[Cloudflare に設置する](#本番構築とデプロイ) · [AI クライアントを設定する](#ai-クライアント別の接続手順) · [動作を確認する](docs/verification-checklist.md)

`example.com`、`<subdomain>`、パスワード管理ツールの項目名は例です。実際の接続先は自分で用意してください。個人用の設定・運用記録・書庫のデータは Git の管理対象から外します。

<details>
<summary><strong>MCP サーバー仕様</strong>　5 つのツールの入出力、認証、制限値</summary>

## MCP サーバー仕様

### エンドポイント

| 環境 | URL | 認証 |
| --- | --- | --- |
| **本番（MCP Server Portal・推奨）** | `https://mcp.example.com/mcp` | ローカルエージェント: Access Service Token<br>ChatGPT / claude.ai 等: Managed OAuth + GitHub SSO<br>（ツール名は `my-library_*` に名前空間化。詳細: [docs/mcp-portal-operations.md](docs/mcp-portal-operations.md)） |
| **本番（MCP Worker に直結）** | `https://my-library-mcp.<subdomain>.workers.dev/mcp` | 本人の Cloudflare Access Managed OAuth。`mcpAllowDirectOwnerOAuth` が `true` の場合に利用可能 |
| **ローカル開発** | `http://127.0.0.1:8789/mcp` | `Authorization: Bearer local-dev-mcp-bearer-token`（`localhost` 限定） |

- **トランスポート**: Streamable HTTP（ステートレス、2025 系・2026-07-28 系の両プロトコルに対応）。

### 提供ツール・リソース一覧

MCP は HTML 資料のみを扱います。全ツールに OAuth 認証前提のメタデータ（`_meta.securitySchemes: [{ type: "oauth2" }]`）および `annotations` を設定しています。

**削除・一般公開・アクセス権限変更・インフラ管理のツールは意図的に実装していません**（削除は管理画面からゴミ箱へ移す操作のみ。ゴミ箱内の資料は全ツールから見えず、`get_document` / `update_document` / `edit_document` は 404 になります）。

| 名前 | 種別 | アノテーション | 概要 |
| --- | --- | --- | --- |
| `publish_html` | ツール（書込） | `readOnly: false`, `destructive: false` | 自己完結型 HTML 文字列を新規登録し、非公開の閲覧 URL を返す |
| `search_documents` | ツール（読取） | `readOnly: true`, `idempotent: true` | タイトル・概要・本文・プロジェクト名・タグを NFKC 正規化で検索（HTML 本文は返さない） |
| `get_document` | ツール（読取） | `readOnly: true`, `idempotent: true` | 資料のメタデータ・HTML 本文・閲覧 URL を取得（既読状態は変更しない。大容量時は分割取得） |
| `update_document` | ツール（書込） | `readOnly: false`, `destructive: true`, `idempotent: false` | `document_id` と閲覧 URL を維持したまま本文の全面差し替えやメタデータを更新 |
| `edit_document` | ツール（書込） | `readOnly: false`, `destructive: true`, `idempotent: false` | 既存 HTML に対し `old_str` → `new_str` の差分置換をサーバー側で原子的に適用（全文再生成不要） |
| `my-library://guides/html-v2-light` | リソース（読取） | — | リモート AI クライアント向けの自己完結型 HTML・Viewer CSP 制約ガイド |

### 各ツールの入出力と挙動

#### 1. `publish_html`

未読状態で新規登録し、一覧・検索へ即時反映します。

- **入力**:
  - `title`（必須, 1〜200 文字）: 資料タイトル
  - `html`（必須, 既定上限 5 MiB）: 自己完結型 HTML 全文（ローカルファイルパスではなく文字列）
  - `project`（必須, 1〜120 文字）: プロジェクト名（未作成なら自動作成）
  - `summary`（任意, 最大 1,000 文字）: 概要
  - `tags`（任意, 最大 20 個・各 50 文字）: タグ配列
  - `source`（任意, 最大 64 文字）: 生成元 AI 名（例: `chatgpt`, `claude`, `codex`, `claude-code`）
  - `idempotency_key`（任意, 1〜128 文字）: 重複登録防止キー（同一内容の再送は既存 ID を返し、異なる内容の再送は `409 conflict`）
- **出力**: `document_id`, `title`, `url`, `created_at`, `project`, `version`, `created`

#### 2. `search_documents`

検索語と検索対象をともに NFKC 正規化して小文字で照合します。全角・半角の違いを問わず、`café` で本文の `CAFÉ` も見つかります。強調やリンクのタグをまたぐ語も検索できます。長文の検索用テキストは D1 に分割して保存し、20 万文字を超えた部分も検索対象にします。検索結果に HTML 全文は含めません。

- **入力**:
  - `query`（必須, 最大 300 文字）: 検索キーワード（空文字で最新一覧を取得可能）
  - `project`（任意）: プロジェクト名で絞り込み（NFKC 照合）
  - `tags`（任意）: タグ配列（指定タグすべてを含む資料に絞り込み）
  - `limit`（任意, 1〜50, 既定 10）: 取得件数
- **出力**: `query`, `total_returned`, `documents[]`（`document_id`, `title`, `project`, `summary`, `tags`, `url`, `updated_at`, `snippet?`）

#### 3. `get_document`

- **入力**:
  - `document_id`（必須）: 資料 ID
  - `offset`（任意、0 以上）は HTML の取得開始位置です。
  - `max_chars`（任意、既定の設定では 1,000〜200,000）は 1 回の取得上限です。
  - `expected_version`（任意、1 以上）で取得する版を指定できます。
- **大容量時の挙動**　`offset` と `max_chars` を省略して上限を超えると、`document_too_large` とともに現在の `version`、分割取得例 `chunk_example`、閲覧 URL を返します。
- **出力**: `document_id`, `title`, `project`, `summary`, `tags`, `source?`, `version`, `size_bytes`, `is_read`, `is_favorite`, `created_at`, `updated_at`, `url`, `html`, `chunk?`

分割取得は `offset: 0` から始めます。`chunk.has_more` が `true` の間は、直前の `chunk.next_offset` を次の `offset` に、最初の `version` を毎回の `expected_version` に指定します。途中で版が変わると `409 conflict` になります。取得済みの断片を破棄し、`expected_version` を外して先頭から取り直してください。

位置・長さは UTF-16 コード単位です。「𠮷」のような 2 単位の文字が境界に来ると、その文字を次の断片に回します。`chunk.length` は実際に返した長さ、`chunk.total_length` は BOM も含めた HTML 全体の長さです。サロゲートペアの途中を `offset` に指定すると `400 invalid_input` になります。

#### 4. `update_document`

- **入力**:
  - `document_id`（必須）
  - `expected_version`（任意, 1 以上の整数）: 楽観ロック用バージョン指定（現在と異なる場合は `409 conflict`）
  - `html` / `title` / `project` / `summary` / `tags`（各任意、1 つ以上必須）
- **挙動と保護**:
  - 既存資料の一部を推敲・修正する場合は、全文を再生成せず済む `edit_document` を優先してください。
  - 未指定のメタデータ（`title`・`project`・`summary`・`tags`・`source`）とお気に入り状態は保持されます。
  - メタデータのみの更新（`html` 未指定）では既存の既読／未読状態も保持されます。
  - `html` 更新時は新バージョンの R2 キーへ先に書き込んでから D1 を原子的に切り替え、旧キーを後片付けします（旧本文は復元不可。同一内容の再送でも `version` / `updated_at` は進みます）。
  - 他の更新と競合した場合は `409 conflict` を返し、本文・メタデータ・タグ索引のいずれも変更しません。
- **出力**: `document_id`, `title`, `project`, `summary`, `tags`, `url`, `version`, `updated_at`

#### 5. `edit_document`

既存 HTML の一部を修正・推敲する際に、AI が HTML 全文を再出力せず差分だけで更新するためのツールです。

- **入力**:
  - `document_id`（必須）: 対象資料 ID
  - `expected_version`（必須, 1 以上の整数）: `get_document` で取得した現在のバージョン（他の更新と食い違えば `409 conflict`）
  - `edits`（必須, 1〜200 件）: `{ old_str, new_str }` の配列。指定順に完全一致で置換
  - `title` / `project` / `summary` / `tags`（各任意）: 本文と同時に更新するメタデータ
- **挙動と保護**:
  - すべての `old_str` が本文内でちょうど 1 か所だけ一致しなければ全体を拒否し、D1・R2 ともに一切変更しません。
  - 置換後の HTML にもサイズ上限・HTML 検証・検索テキスト抽出を適用し、新しい本文を保存してから参照先を切り替えます。
  - `document_id`・閲覧 URL・未指定のメタデータ・お気に入り状態は維持されます。
- **出力**: `document_id`, `title`, `project`, `summary`, `tags`, `url`, `version`, `updated_at`, `edits_applied`

### セキュリティ・制限値

- **サイズ上限**: HTML の標準上限は UTF-8 で 5 MiB（`MAX_MCP_HTML_BYTES`）です。通常の MCP リクエストは 6 MiB までです。`publish_html` と `update_document` は、HTML 原本とその他の JSON 部分の合計が 6 MiB 以内なら、エスケープ後の送信サイズが 11 MiB までのリクエストを受け付けます。管理画面で HTML を登録・差し替えするときの送信サイズも 11 MiB までです。
- **レート制限**: Cloudflare Workers Rate Limitingにより、全体 60 回/60 秒（`MCP_RATE_LIMITER`）、書き込みツール 20 回/60 秒（`MCP_WRITE_RATE_LIMITER`）。
- **オリジン・CSRF 保護**: `createMcpHandler` による `Host` / `Origin` 検証に加え、MCP ではブラウザ Cookie を受け付けず `Cf-Access-Jwt-Assertion` ヘッダのみを検証します。
- **機密ログ抑止**: HTML 本文・JWT・Bearer トークン・シークレットは一切ログ出力しません。

</details>

<details>
<summary><strong>AI クライアント別の接続手順</strong>　ChatGPT・Claude・Codex・Claude Code・Antigravity</summary>

## AI クライアント別の接続手順

以下は [MCP Server Portal を構築](docs/mcp-portal-operations.md#初回セットアップ) して `https://mcp.example.com/mcp` に接続する例です。ローカルで動くエージェント（Codex / Claude Code / Antigravity）はクライアント専用の Service Token、Web の AI（ChatGPT / claude.ai）は Managed OAuth（GitHub SSO）で認証します。Portal 経由のツール名は `my-library_publish_html` のように `my-library_` が付きます。

| クライアント | 認証 | 設定先 |
| --- | --- | --- |
| ChatGPT | OAuth（DCR + GitHub SSO） | Settings → Apps & Connectors |
| claude.ai / Claude Desktop | OAuth（DCR + GitHub SSO） | Settings → Connectors |
| Claude Code | Service Token `mcp-portal-claude-code` | `claude mcp add`（`~/.claude.json`） |
| Codex | Service Token `mcp-portal-codex` | `~/.codex/config.toml` |
| Antigravity | Service Token `mcp-portal-antigravity` | `~/.gemini/config/mcp_config.json`（`mcp-remote`） |

- Service Token はクライアントごとに発行します。設定ファイルに平文で保存する場合は権限を `0600` にしてください。トークンの更新・失効手順は [Portal 運用ガイド](docs/mcp-portal-operations.md) を参照してください。
- Portal を使わず OAuth で MCP Worker に直接接続する場合は、接続先を `https://my-library-mcp.<subdomain>.workers.dev/mcp` に変更します。ツール名に `my-library_` は付きません。両方の接続を登録すると同じツールが重複します。

### ChatGPT（カスタム MCP コネクタ）

1. **Settings → Apps & Connectors（または Developer Mode / Connectors）→ Create / Add Custom MCP** を開きます。
2. **Name** を `my-library-mcp`、**MCP Server URL** を `https://mcp.example.com/mcp` にします。
3. **Authentication** で **OAuth** を選択して作成します（Client ID / Secret の手動入力は不要。Managed OAuth の Discovery と DCR を利用）。
4. 表示された GitHub のログイン画面で本人アカウント（プライマリメールが `OWNER_EMAIL` と一致するもの）で認証します。
5. `my-library_publish_html`・`my-library_search_documents`・`my-library_get_document`・`my-library_update_document`・`my-library_edit_document` の 5 ツールが検出されることを確認します（Portal の管理用ツール `portal_*` も表示されます）。
6. チャットで「調査結果を HTML 資料にまとめて、資料閲覧サイトに登録して」と指示し、返された `https://my-library-view.<subdomain>.workers.dev/d/<id>` を Mac / iPhone で開きます。

### Claude（claude.ai / Claude Desktop）

1. **Settings → Connectors → Add custom connector** を開きます。
2. **Name** を `my-library-mcp`、**Remote MCP server URL** を `https://mcp.example.com/mcp` にします。Advanced settings の OAuth Client ID / Secret は空欄のままにします。
3. **Connect** を押し、GitHub のログイン画面で本人アカウントで認証します。claude.ai で追加したコネクタは Claude Desktop とモバイルアプリにも反映されます。

### 資料について AI に質問する

閲覧画面右上の質問アイコン、または管理画面のカードのメニュー「AIに質問する…」から、ChatGPT・Gemini・Claude のいずれかを選びます。選んだサービスが新しいタブで開き、資料名・プロジェクト名・閲覧 URL と、My Library の MCP ツール `get_document` で該当資料を取得する指示がクリップボードに入ります。Portal 経由での実際のツール名は `my-library_get_document` です。

- **ChatGPT** は従来どおり `?prompt=` で質問文を下書きします。コネクタ名は `my-library-mcp` を使用してください。iPhone アプリなどで入力欄が空の場合は、コピーした文を貼り付けます。
- **Claude** は新規チャットの URL（`https://claude.ai/new?q=...`）に下書きを渡します。質問文はコネクタ名 `my-library-mcp` を前提にしています。入力欄が空の場合はコピー済みの文を貼り付けてください。
- **Gemini** は開いたら、入力欄にコピー済みの文を貼り付けます。MCP に接続していない場合は質問に必要な本文も貼り付けてください。

質問文の末尾に聞きたいことを追記して送信します。MCP 接続済みの場合はツール経由で本文を読みます。接続できない場合は、質問に必要な本文も貼り付けてください。

自動コピーできない場合は、元の画面に手動コピー用の質問文が表示されます。ゴミ箱内の資料では質問操作は非表示です。

### Claude Code（CLI）

1Password CLI（`op`）を使う例です。保管庫と項目名を置き換えてください。値は `~/.claude.json` に保存されます。

```bash
claude mcp add --transport http --scope user portal https://mcp.example.com/mcp \
  --header "CF-Access-Client-Id: $(op read 'op://<vault>/<item>/client_id')" \
  --header "CF-Access-Client-Secret: $(op read 'op://<vault>/<item>/client_secret')"
```

`claude mcp list` で `portal: https://mcp.example.com/mcp (HTTP) - ✔ Connected` と表示されれば完了です。

### Codex（CLI / IDE / デスクトップアプリ）

`~/.codex/config.toml` に追記し、`chmod 600 ~/.codex/config.toml` を実行します。`<...>` は パスワード管理ツールの値に置き換えます。

```toml
[mcp_servers.portal]
url = "https://mcp.example.com/mcp"

[mcp_servers.portal.http_headers]
"CF-Access-Client-Id" = "<Codex 用 client_id>"
"CF-Access-Client-Secret" = "<Codex 用 client_secret>"
```

`codex mcp list` に `portal` が `enabled` で表示されれば完了です（`Auth` 列の `Not logged in` は OAuth を使わないためで、問題ありません）。

### Antigravity

Antigravity は `mcp-remote` を stdio ブリッジとして Portal に接続します。`~/.gemini/config/mcp_config.json` に次を追加し、`chmod 600 ~/.gemini/config/mcp_config.json` を実行してから Antigravity を再起動します（`command` と `PATH` は Homebrew の Node.js を使う場合の例）。`args` の `${...}` は `mcp-remote` が同じエントリの `env` の値で置き換えます。

```json
{
  "mcpServers": {
    "portal": {
      "command": "/opt/homebrew/bin/npx",
      "args": [
        "-y", "mcp-remote", "https://mcp.example.com/mcp",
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

### HTML 資料の作成と登録

HTML の作成は AI クライアントが担当します。My Library が受け取るのは、作成済みの自己完結型 HTML です。資料の生成に使うスキルは別リポジトリで管理しており、[keimvm/skills の html スキル](https://github.com/keimvm/skills/tree/main/skills/html) の利用を推奨します。

資料の登録は MCP の `publish_html`、部分修正は `edit_document`、全面差し替えやメタデータ更新は `update_document` を使用します（大きなローカル `.html` ファイルは管理画面からもアップロード／差し替えできます）。

</details>

<details>
<summary><strong>ローカル開発とテスト</strong>　検証コマンドと MCP の起動方法</summary>

## ローカル開発とテスト

Node.js 22.18 以降の 22 系、または 24.11 以上で、初回は `npm ci` を実行します。E2E を実行する場合は `npx playwright install chromium webkit` でブラウザーを準備してください。

### 管理画面の一覧と原本配信

- `GET /api/owner/documents?view=console&filter=all` は更新日時、作成日時、資料 ID の降順に最大 50 件を返します。`limit` は 1〜50 件で、同じ条件に `cursor=<nextCursor>` を追加すると続きが届きます。`nextCursor` が `null` なら最後です。
- `filter` は `all`・`unread`・`favorite`・`trash` から選びます。検索語 `q`、プロジェクト `projectId`、タグ `tag` はゴミ箱以外で使えます。検索を始めると管理画面は未読・お気に入りの選択を一時解除し、プロジェクト・タグの範囲を保ちます。ゴミ箱は削除日時の降順で、資料は `trash` に入ります。従来の `filter` 省略時は通常一覧の初回にゴミ箱の先頭分も返します。
- `GET /api/owner/scopes` は、絞り込みのメニューに出すプロジェクトと、2 件以上の資料に付いたタグ（多い順に 12 個）を、資料の件数とともに返します。
- 初回に全体の件数や日別の件数を取得します。`group=projects` ではプロジェクト名順に各 5 件までを表示し、カードを開くとそのプロジェクトの続きだけを取得します。閲覧後は開いていたページ数と行の位置を復元します。
- 画面に戻ったときは `If-None-Match` で一覧を再確認します。一覧の条件と D1 の変更番号が同じなら、資料行を読み直さずに `304` を返します。途中で一覧が変わると古いカーソルには `409` を返し、管理画面は表示していた範囲を先頭から取り直します。
- PDF の閲覧・ダウンロードでは、認証後に単一の `Range: bytes=…` を受け付けます。指定範囲だけを R2 から読み出し、`206` と `Content-Range`、`Content-Length` を返します。範囲外は `416` です。複数範囲の指定や `If-Range` と現在の ETag が一致しない場合は全体を返します。`HEAD` では本文を読み出しません。

### 変更箇所とテストの対応

資料の書き込みは [db.ts](src/shared/db.ts) に集約しています。検索結果の抜粋を変えるときは、[document-queries.ts](src/shared/document-queries.ts) の `documentSelection` で本文の取得範囲を、[html.ts](src/shared/html.ts) の `buildSearchSnippet` で表示する文字列を確認します。

| 変更したい箇所 | 主な実装 | 関連するテスト |
| --- | --- | --- |
| 登録・差し替え・部分編集 | [入力検証と置換](src/shared/document-input.ts)、[入力と応答の型](src/shared/types.ts)、[上限と保持期間](src/shared/document-limits.ts) | [入力と省略値](test/unit/document-input.test.ts)、[更新時の整合性](test/unit/db-consistency.test.ts) |
| 検索・一覧・本文取得 | [照会と一覧用データの組み立て](src/shared/document-queries.ts)、[検索用の本文抽出](src/shared/html.ts)、[長文の分割と索引の更新](src/shared/document-search.ts) | [検索](test/unit/db-search.test.ts)、[長文と移行](test/unit/document-search.test.ts)、[一覧](test/unit/listing.test.ts)、[管理画面と MCP からの検索](test/e2e/search.spec.ts) |
| 一覧のページ分けと再確認 | [管理 API のページ取得](src/workers/admin/listing.ts)、[D1 の変更番号](src/shared/listing-revision.ts)、[画面のページ取得](web/console/pages.js)、[カード表示](web/console/cards.js) | [同時刻の資料と絞り込み](test/unit/document-pages.test.ts)、[スクロールと復帰](test/e2e/pagination.spec.ts) |
| 既読・移動・ゴミ箱・R2 の回収 | [書き込み処理](src/shared/db.ts)、[管理 API と日次処理](src/workers/admin/index.ts) | [管理 API](test/unit/admin-api.test.ts)、[ゴミ箱](test/unit/db-trash.test.ts)、[削除と復元の競合](test/unit/trash-purge.test.ts)、[別タブからの復元](test/e2e/app.spec.ts)、[保存失敗時の回収](test/unit/db-consistency.test.ts) |
| バックアップと復旧 | [取得と照合](scripts/backup.mjs)、[検証と復元](scripts/restore.mjs)、[D1 取り込み用 SQL の生成](scripts/restore-sql.mjs) | [形式別の復元と異常時の中止](test/unit/backup.test.ts)、[長文を含むローカル D1 への復旧](test/e2e/restore.spec.ts) |
| 管理画面・アップロード | [画面](web/index.html)、[画面の初期化](web/console.js)、[機能別の処理](web/console/)、[配色](themes/site/)、[アセット生成](scripts/build-assets.mjs) | [カードと閲覧の切り替え](test/e2e/cards.spec.ts)、[一覧操作](test/e2e/console.spec.ts)、[一覧の横での閲覧・続けて読む操作・キーボード](test/e2e/reader.spec.ts)、[変更の保存と取り消し](test/e2e/reader-changes.spec.ts)、[一覧の位置](test/e2e/reader-places.spec.ts)、[資料の中の動き](test/e2e/reader-document.spec.ts)、[状態の保存と閲覧後の復帰](test/e2e/reading-list.spec.ts)、[アップロード](test/e2e/upload.spec.ts) |
| サイト連携と配色 | [設定生成](scripts/configure-workers.mjs)、[管理画面の配信](src/workers/admin/index.ts)、[配色の切り替え](web/theme-toggle.js) | [設定値の検証](test/unit/configure-workers.test.ts)、[配信範囲](test/unit/admin-api.test.ts)、[共通ナビゲーションと資料の状態保持](test/e2e/site-navigation.spec.ts)、[単独利用と Viewer](test/e2e/appearance.spec.ts) |
| PDF の登録・配信 | [バイナリ受信と形式検証](src/shared/pdf.ts)、[管理 API](src/workers/admin/index.ts)、[原本配信](src/workers/viewer/index.ts) | [失敗時の保護と検索](test/unit/pdf.test.ts)、[部分取得](test/unit/viewer.test.ts)、[登録・管理・50 MiB の転送](test/e2e/pdf.spec.ts) |
| 閲覧・資料の隔離 | [Viewer](src/workers/viewer/index.ts)、[本文の加工](src/shared/html.ts)、[CSP](src/shared/security.ts) | [閲覧](test/e2e/viewer.spec.ts)、[隔離](test/e2e/isolation.spec.ts) |
| 手元の HTML の登録 | [共通スキル](.agents/skills/my-library/SKILL.md)、[原本と認証](.agents/skills/my-library/scripts/publish.mjs)、[Portal 通信](.agents/skills/my-library/scripts/portal.mjs) | [原本の転送、再送、応答の検証](test/unit/my-library-skill.test.ts) |
| MCP | [HTTP と認証](src/workers/mcp/index.ts)、[ツール定義と入出力](src/workers/mcp/server.ts) | [ツールの仕様](test/unit/mcp.test.ts)、[登録から閲覧まで](test/e2e/mcp.spec.ts) |
| 認証・構成 | [認証](src/shared/auth.ts)、[Worker 設定生成](scripts/configure-workers.mjs) | [アクセス制御](test/unit/auth-and-security.test.ts)、[設定生成](test/unit/configure-workers.test.ts) |
| 運用コマンド | [引数の検査](scripts/cli-args.mjs)、[Access](scripts/apply-access.mjs)、[MCP Portal](scripts/apply-mcp-portal.mjs)、[本番確認](scripts/check-production.mjs) | [引数と既定値](test/unit/cli-args.test.ts)、[ポリシーの切り替え](test/unit/access-script.test.ts)、[トークンの許可範囲](test/unit/mcp-portal-script.test.ts)、[MCP の拒否判定](test/unit/check-production.test.ts) |

### 変更に応じた検証

変更内容に合わせ、次のどちらか一つを実行します。

| 変更内容 | コマンド | 実行する工程 |
| --- | --- | --- |
| 通常のコード変更 | `npm run check` | アセット生成 → 型チェック → 単体テスト |
| ブラウザーや Worker を通した確認が必要な変更（既読ボタンの送信処理、認証、Viewer の隔離など） | `npm test` | `check` → E2E（デスクトップ Chromium とモバイル設定の WebKit） |

E2E は実行ごとに空きポートと一時ディレクトリを確保し、3 つの Worker でテスト用の D1 と R2 を共有します。開発用の `dev:*` は起動したままにできます。同じ作業ツリーで E2E を並行実行する場合は、`--output=test-results/upload` など実行ごとに別の出力先を指定すると、失敗時のトレースも分けて保存できます。

開発中はファイル名を指定して再実行できます。単体テストは `test/unit/`、E2E は `test/e2e/` からの相対パスです。どちらも先に画面のアセットを生成します。

```bash
npm run test:unit -- db-search.test.ts listing.test.ts
npm run test:unit -- --test-name-pattern="a retry" document-input.test.ts
npm run test:e2e -- upload.spec.ts --project=chromium-desktop
```

型だけを再確認するときは `npm run typecheck`、生成物がないときや画面の変更後は `npm run build` を使います。アセット生成時にブラウザー用 JavaScript の構文も検査します。`web/console/` の機能別の関数と `web/console.js` は同じスコープにまとめ、認証付きの `/console.js` として配信します。

不変条件の検出力は Git の作業ツリーで `npm run test:mutations` を実行して確認します。検査対象のソースを未コミットの変更も含めて一時ディレクトリに複製し、変異ごとに元のコピーからやり直します。

### ローカル 3 Worker の手動起動

[ローカルで試す](#ローカルで試す) の手順で Admin（`http://admin.localhost:8787`）、Viewer（`http://viewer.localhost:8788`）を起動します。MCP も試す場合は別のターミナルで次を実行します。

```bash
npm run dev:mcp
```

3 つの Worker は `.wrangler/shared-state` の D1 / R2 を共有します。SQLite WAL の初期化が競合しないよう、Admin を先に起動してください。

### MCP Inspector でのプロトコル動作確認（ローカル）

ローカル開発モード（`localhost` 限定、本番ホストでは無効）では `Authorization: Bearer local-dev-mcp-bearer-token` で `http://127.0.0.1:8789/mcp` に接続できます。

```bash
# CLI モードでの疎通・スキーマ確認
npx @modelcontextprotocol/inspector --cli http://127.0.0.1:8789/mcp \
  --transport http \
  --header "Authorization: Bearer local-dev-mcp-bearer-token" \
  --method tools/list --strict

# Web UI で対話確認する場合
npx @modelcontextprotocol/inspector
# Transport: Streamable HTTP / URL: http://127.0.0.1:8789/mcp
# Custom Header: Authorization: Bearer local-dev-mcp-bearer-token
```

</details>

<details>
<summary><strong>本番構築とデプロイ</strong>　Cloudflare の準備から非公開の確認まで</summary>

## 本番構築とデプロイ

まず [ローカルで試す](#ローカルで試す) 手順で起動を確認してください。本番には Cloudflare アカウント、管理画面用の独自ドメイン、[Workers のサブドメイン](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/)、Zero Trust と GitHub のアカウントが必要です。R2 を有効にし、Wrangler のログイン先と対象アカウントを確認します。Access の操作には `CLOUDFLARE_API_TOKEN` を環境変数で渡します。

**3 つの Worker と Access の環境設定は 1 か所で管理します。**

| ファイル | 用途 | Git 管理 |
| --- | --- | --- |
| [config/access.example.json](config/access.example.json) | Access と Worker に必要な項目のひな形 | あり |
| `config/access.local.json` | 自分のアカウント、ホスト名、所有者、D1 ID、Access の AUD | なし |
| `src/workers/*/wrangler.jsonc` | 共通の設定と開発用の `env.local` | あり |
| `src/workers/*/wrangler.production.jsonc` | 自動生成する本番設定。手で編集しない | なし |

非公開の運用フォルダーで設定を管理する場合は、`MY_LIBRARY_ACCESS_CONFIG` に Access 設定ファイルの絶対パスを指定できます。`access:apply` と `configure:workers`、各 `deploy:*`、`backup` が同じ設定を使います。`access:apply -- --config ...` を明示した場合はそのコマンドだけ指定先が優先されます。

`npm run` でオプションを渡すときは、`npm run access:apply -- --dry-run` のようにコマンド名の後ろに `--` を挟みます。区切りを忘れると npm がオプションを受け取ってしまいます。`access:apply` と `portal:apply` は、npm が受け取った `--dry-run` や `--config` を環境変数から検出した場合、適用前に停止します。使えるオプションは `npm run access:apply -- --help` などで確認できます。

API トークンや Client Secret はこれらのファイルに書かず、環境変数や [Workers Secrets](https://developers.cloudflare.com/workers/configuration/secrets/) を使います。コマンド出力にはメールアドレスやホスト名が含まれるため、そのまま公開しないでください。

### 認証方式（Cloudflare Access Managed OAuth）

本システムは **Cloudflare Access の Managed OAuth** を採用しています。

- **OAuth 2.1 適合**:
  - Protected Resource Metadata（RFC 9728）: 未認証リクエストに `401 Unauthorized` と `WWW-Authenticate`（`resource_metadata` URL 付き）を返却。
  - Authorization Server Metadata（RFC 8414）: `https://<team>.cloudflareaccess.com/.well-known/oauth-authorization-server` で自動発見。
  - PKCE（S256）・Dynamic Client Registration（RFC 7591）・Resource Indicators（RFC 8707）を Access 側が処理。
- **本人限定と二重検証**: Access ポリシーで `ownerEmail` 1 件のみを GitHub SSO（`allowed_idps`＋`require.login_method`）で許可し、さらに MCP Worker 側で毎回 `Cf-Access-Jwt-Assertion`（RS256 署名・`iss`・`exp`・`nbf`・専用 `MCP_ACCESS_AUD`）を検証し、本人の直結 OAuth では `email === OWNER_EMAIL` を要求します（`MCP_ALLOW_DIRECT_OWNER_OAUTH` が `"true"` のときのみ有効、`"false"` で無効、それ以外の値は拒否）。他アプリの AUD や Cookie 単独での認証は拒否します。
- **Service Token の例外（MCP Server Portal 経由のみ）**: Service Token は原則拒否しますが、`mcp.example.com` の Portal からの上流アクセスに限り、Origin 専用 Service Token の JWT（`common_name === MCP_PORTAL_SERVICE_TOKEN_CLIENT_ID`、`email` なし）と `X-MCP-Portal-Token` ヘッダの `MCP_PORTAL_TOKEN` の両方が揃った場合に本人として受け付けます。この 2 つが同時に漏えいすると本人と同じ MCP 権限を持つため、両方を安全なパスワード管理ツールと Cloudflare の暗号化ストアで管理してください（詳細は [docs/mcp-portal-operations.md](docs/mcp-portal-operations.md)）。

### デプロイ手順（Access 先設定が必須）

本番デプロイは **必ず Cloudflare Access（Managed OAuth 含む）の保護を先に適用・確認してから** Worker をデプロイします。

#### 1. D1 / R2 の作成（初回構築時のみ）

```bash
npx wrangler d1 create my-library-db
npx wrangler r2 bucket create my-library-documents
```

表示された D1 の `database_id` を控えます。R2 の公開配信やカスタムドメインは有効にしません。既存の書庫を使う場合は、D1 と R2 を作り直さず、同じアカウントの既存リソースを指定してください。

#### 2. Cloudflare Access（GitHub SSO・3 アプリ・MCP Managed OAuth）を先に適用

1. GitHub の **Settings → Developer settings → OAuth Apps → New OAuth App** で OAuth App を作成します。
   - **Homepage URL**: `https://<team-domain>`（例: `https://<team>.cloudflareaccess.com`）
   - **Authorization callback URL**: `https://<team-domain>/cdn-cgi/access/callback`
2. Cloudflare Dashboard の **Zero Trust → Integrations → Identity providers → Add new → GitHub** に Client ID / Client secret を登録し、**Test** でログイン成功および返却されるメールアドレスが `OWNER_EMAIL` と一致することを確認します。
3. 初回だけ設定ファイルを作ります。既存の設定があればそのファイルを使い、`workers` がない場合はひな形からこの項目を追加してください。

```bash
cp -n config/access.example.json config/access.local.json
chmod 600 config/access.local.json
```

4. `accountId`、`teamDomain`（例 `team.cloudflareaccess.com`）、`ownerEmail`、`adminHost`（管理用の独自ドメイン）を入力します。`viewerHost` と `mcpHost` は `REPLACE_SUBDOMAIN` だけを同一アカウントのサブドメインに置き換えます。`workers.databaseId` に手順 1 の ID を設定し、3 つの AUD は次の出力を待ちます。Portal 用の 2 項目は初回は空欄のままにします。
5. 変更予定のアカウント・ホスト・ポリシーを確認したうえで適用します。これらは Cloudflare に接続する操作です。

```bash
npm run access:apply -- --dry-run
# 内容を確認してから適用
npm run access:apply
```

- 実際に適用したときの `summary` から `adminOwnerAud`・`viewerOwnerAud`・`mcpOwnerAud` の 3 つを、設定ファイルの `workers` 内の同名項目へ転記します。
- Cloudflare Dashboard（Zero Trust → Access controls → Applications → `My Library MCP (Owner Managed OAuth)` → Advanced settings）で **Managed OAuth が有効** であることを確認します。
- `apply-access.mjs` は DCR（`dynamic_client_registration.enabled = true`）と localhost / 127.0.0.1 のリダイレクト URI を常に許可します。Web クライアント（claude.ai / ChatGPT など）のリダイレクト URI は `mcpOAuthAllowedRedirectUris` で指定します（未指定時は既存設定を維持）。
- `sessionDuration`（既定 `336h` = 2 週間）は Admin・Viewer・MCP の Access セッションと、MCP の Managed OAuth の grant session（リフレッシュトークンの有効期限, `oauth_configuration.grant.session_duration`）に共通で適用されます。AI クライアントはこの期間内ならブラウザでの再認証なしにトークンを更新し、更新のたびに Access ポリシー（本人メール＋GitHub SSO）が再評価されます。アクセストークンの有効期限（`grant.access_token_lifetime`, Cloudflare 既定 15 分）は既存設定を維持します。
- IdP の一覧権限がない最小権限トークンで再適用する場合や、アカウントに GitHub IdP が複数ある場合は、対象の GitHub IdP ID を `githubIdpId` に明記します。

#### 3. 設定を生成して本番 D1 にマイグレーションを適用

サイト連携は任意です。管理ホストの `/_rail/site.js` に信頼できる共通ナビゲーションを配信する場合だけ、`workers.siteNavigation` に真偽値の `true` を指定します。スクリプトには管理画面と同じ権限があるため、配信元と Access の保護範囲を確認してください。省略または `false` の場合は共通ナビゲーションを読み込みません。

連携用のルートはサイト側で管理します。応答が遅いときや読み込みに失敗したときも、My Library 単独で資料を探して読めます。[サイト連携の仕様](docs/software-stack.md#管理画面のサイト連携)

```bash
npm run configure:workers
```

`configure:workers` は手元で設定ファイルを生成するだけで、Cloudflare への変更は行いません。3 ホストすべてについて、Access の保護対象と配信先が一致し、許可した本人以外のアクセスが拒否されることを確認します。対象のアカウントと D1 の ID を確認してから次を実行します。

```bash
npx wrangler d1 migrations apply my-library-db --remote --config src/workers/admin/wrangler.production.jsonc
```

**Worker のデプロイ前に、`0012` までのマイグレーションを適用してください。** 既存の資料は残ります。

- `0003` で検索用の正規化キーを、`0004` でゴミ箱に移した日時を保存する列を追加します。Admin Worker のデプロイで日次削除の Cron Trigger が毎日 03:17（日本時間）に設定されます。
- `0005` と `0006` は検索用データの補完と資料の一覧表示に使うインデックスを追加します。
- `0007` は長文の検索用テーブルを追加します。
- `0008` は資料をゴミ箱へ移すたびに増える番号を追加します。復元・「元に戻す」・手動の完全削除では、画面に表示したときの番号と本文の版が現在の資料と一致するかを確認します。更新前から開いていた管理画面は再読み込みしてください。
- `0009` は資料の形式を保存する列を追加します。既存の資料はすべて HTML として扱います。原本の移動や再登録は不要です。
- `0010` は本文検索用の小文字の列と、索引を作成した原本のキーを追加します。`</head>` が省略された HTML も含め、既存の HTML はキーワード検索のたびに最大 4 件ずつ R2 の原本から索引を作り直します。処理前の資料には古い索引を使うため、すべての検索結果に反映されるまで数回の検索が必要な場合があります。ゴミ箱内の資料は復元後に処理し、新規登録や本文の差し替えでは保存時に索引を作ります。
- `0011` は R2 の回収キューに再試行の開始時刻を追加します。保存エラーの後に原本の存在を確認できなければ、すぐに削除を試み、5 分経過後の書き込みや日次処理で再度回収します。既存のキューと通常の削除失敗時の再試行には待ち時間を設けません。
- `0012` は一覧のページ取得用インデックスと、一覧の変更番号を保持する `listing_revision` を追加します。管理・閲覧・MCP の各 Worker が一覧に影響する書き込みと同じトランザクションで変更番号を進めます。3 つの Worker の更新後、開いていた管理画面を再読み込みしてください。

#### 4. 各 Worker をデプロイ

旧版の Viewer と MCP は PDF を HTML として扱うため、PDF 登録を有効にする Admin は最後に更新します。各コマンドは実行時に設定を再生成します。設定を変更したら Access と配信先を再確認してください。パッケージの作成だけを試すときは、`npm run deploy:admin -- --dry-run` のように `-- --dry-run` を付けます。

```bash
npm run deploy:viewer
npm run deploy:mcp
npm run deploy:admin
```

#### 5. 本番の非公開性・OAuth Discovery・R2 非公開性を検証

```bash
npm run verify:prod -- \
  --admin "https://library.example.com" \
  --viewer "https://my-library-view.<subdomain>.workers.dev" \
  --mcp "https://my-library-mcp.<subdomain>.workers.dev" \
  --check-r2 --account-id "<account-id>"
```

[確認項目](docs/verification-checklist.md) に沿って、本人のログインと資料の登録・閲覧も確認します。AI クライアント用に Portal を追加する場合は [初回セットアップ](docs/mcp-portal-operations.md#初回セットアップ) に進んでください。

</details>

<details>
<summary><strong>バックアップと復旧</strong>　D1 と R2 の保存・復元手順</summary>

## バックアップと復旧

通常の資料に保持期限はありません。自動で消えるのは、ゴミ箱に移してから 30 日が経過した資料だけです（Admin Worker の日次 Cron Trigger）。定期的な手動バックアップ・復旧は以下の手順で行えます。

### バックアップ

```bash
npm run backup
# → backups/<YYYYMMDD-HHMMSS>/
#     my-library-db.sql   D1 全体の SQL エクスポート
#     r2-objects/docs/…   ゴミ箱を含め、SQL から参照されている HTML と PDF の原本
#     manifest.json       SQL の SHA-256、資料ごとの ID・形式・R2 キー・SHA-256
```

- エクスポートした SQL の `documents.r2_key` から取得対象を決め、各原本の SHA-256 を `content_sha256` と照合します。資料の更新などで取得や照合に失敗した場合は、バックアップを取り直してください。`manifest.json` は全件成功したときだけ作成されます。
- Wrangler のログイン（または `CLOUDFLARE_API_TOKEN`）を使い、Cloudflare 上のデータは一切変更しません。
- 出力ディレクトリは所有者のみアクセス可能（`0700`・子プロセスも `umask 077`）で作成されます。`--out <dir>` / `--database <name>` / `--bucket <name>` で出力先・対象を変更できます。

> **注意**: バックアップには個人資料が含まれます。`backups/` は `.gitignore` 済みですが、暗号化ストレージ等で安全に保管してください。

### 復旧

1. **手元で検証する**　検証時にメモリ上の SQLite で SQL を実行するため、自分で取得した信頼できるバックアップを指定してください。`--apply` を付けなければ Cloudflare には接続しません。
   ```bash
   node scripts/restore.mjs --from "backups/<YYYYMMDD-HHMMSS>"
   ```
   SQL と `manifest.json` の資料一覧、原本の有無と SHA-256 を照合します。以前のバックアップで SQL のハッシュや形式が記録されていない場合も検証できます。SQL のハッシュは記録がある場合に照合し、`format` 列のない旧版の SQL はすべて HTML として扱います。

   SQL ファイルが [D1 の 1 文あたりの上限](https://developers.cloudflare.com/d1/platform/limits/)（100,000 バイト）を超える場合、元のファイルを保ったまま一時ディレクトリに取り込み用の SQL を作ります。長い検索用テキストは複数の文に分け、SQLite の内部統計は除きます。各文が上限に収まることを確認し、転送前に生成した SQL を手元で実行して元の資料一覧と照合します。一時ファイルは検証・復旧の終了時に削除します。
2. **R2 と D1 を復元する**　復旧先のアカウント、空の D1、非公開の R2 バケットを確認し、復旧中は他の書き込みを止めます。`--apply` は指定先に書き込み、R2 の同名キーを上書きします。D1 への取り込みも追加の確認なしで始まります。
   ```bash
   npm run configure:workers &&
   node scripts/restore.mjs --from "backups/<YYYYMMDD-HHMMSS>" --apply \
     --database my-library-db --bucket my-library-documents
   ```
   [復旧スクリプト](scripts/restore.mjs) が全件のローカル検証を繰り返し、HTML は `text/html; charset=utf-8`、PDF は `application/pdf` で R2 に保存します。1 件ずつ再取得して SHA-256 を確かめ、すべて一致した後に D1 へ SQL を取り込みます。資料の情報は D1 に復元され、R2 のカスタムメタデータは再作成されません。

   原本の欠落、照合の不一致、R2 の転送失敗があれば D1 を変更せずに停止します。すでに転送した原本は R2 に残ります。D1 への取り込み開始後にエラーが出た場合は、取り込みが完了している可能性もあるため、再実行前に D1 の状態を確認してください。
3. **復旧結果を確認する**　旧版から復元した場合は[未適用のマイグレーション](#3-設定を生成して本番-d1-にマイグレーションを適用)を確認します。Access の保護と Worker の疎通を再確認し、本人として HTML・PDF の閲覧と原本のダウンロードを試します。
   ```bash
   npm run verify:prod -- \
     --admin "https://library.example.com" \
     --viewer "https://my-library-view.<subdomain>.workers.dev" \
     --mcp "https://my-library-mcp.<subdomain>.workers.dev" \
     --check-r2 --account-id "<account-id>"
   ```

</details>

<details>
<summary><strong>トラブルシューティング</strong>　接続エラーや資料が動かないときの確認事項</summary>

## トラブルシューティング

| 症状 | 主な原因と対処 |
| --- | --- |
| ChatGPT / Claude で OAuth 開始時に `invalid_target` や `invalid meta` が出る | Portal 用 Access アプリ（`type: mcp_portal`）で Managed OAuth と DCR が有効か確認します。`npm run portal:apply -- --config config/mcp-portal.local.json --dry-run` の後に適用し、`npm run verify:prod -- ... --portal https://mcp.example.com` で `https://mcp.example.com/.well-known/oauth-protected-resource/mcp` が 200 を返すことを確認してください。`invalid_target` は認可リクエストに `resource` が付いていない場合にも返ります。 |
| AI クライアントの登録で `redirect_uri is not allowed by the account configuration` になる、または自動登録できない | そのクライアントのリダイレクト URI が Portal の許可リストにありません。`config/mcp-portal.local.json` の `portalOAuthAllowedRedirectUris` に追加して `portal:apply` を実行します。このスクリプトは許可リストを設定ファイルの内容で置き換えるため、ダッシュボードで追加した URI も設定ファイルに書いてください。Cloudflare は登録要求に許可外の URI が 1 つでもあると全体を拒否します。 |
| Codex / Claude Code / Antigravity から Portal への接続が `401` / `403` になる | クライアント専用の Service Token が設定されていない、別クライアントのトークンを使っている、またはトークンが無効化・期限切れになっています。パスワード管理ツールの値と各設定ファイルのヘッダを確認してください。Origin 専用 Service Token をクライアントに使うと拒否されます。 |
| 認証は通るがツール呼び出しで `401` / `403` が返る | Portal 経由の場合は、`portal:apply` の出力で `sync` が `status: ready` か、`MCP_PORTAL_TOKEN`（Workers Secret と Portal の上流認証情報）と Origin 専用 Service Token が一致しているか確認します（更新手順は [docs/mcp-portal-operations.md](docs/mcp-portal-operations.md) の 5-3 節）。直結の場合は、`src/workers/mcp/wrangler.production.jsonc` の `MCP_ACCESS_AUD` が `apply-access.mjs` 出力の `mcpOwnerAud` と一致しているか、`OWNER_EMAIL` が GitHub アカウントのプライマリ（確認済み）メールアドレスと完全一致しているか確認してください。 |
| `publish_html` で `payload_too_large`（413）になる | UTF-8 の HTML 原本と、JSON に変換した後の送信サイズを確認してください。[サイズ上限](#セキュリティ制限値)を超える場合は、埋め込み画像の解像度や数を下げてください。 |
| `get_document` で `document_too_large` になる | 既定の取得上限は UTF-16 で 200,000 コード単位です。`chunk_example` に従って分割取得し、続きには `chunk.next_offset` と同じ `expected_version` を使ってください。 |
| 閲覧 URL や、HTML の「新しいタブで開く」が `ERR_CONNECTION_RESET` などの接続エラーになる | エラーになったタブの URL が閲覧用ホスト（`*.workers.dev`）なら、使っている端末かネットワークからそのホストに接続できていない可能性があります。スマートフォンのテザリングなど、別の回線で開けるかを試してください。開けた場合は、元の回線・セキュリティソフト・DNS フィルター・VPN が `workers.dev` への接続を止めていないかを確認します。一覧の横に出る資料と、ブラウザーで開く PDF は、管理画面と同じホストを使うため影響を受けません。 |
| グラフや試算が動かない | 通信（`fetch` 等）・WebRTC・`eval`・難読化・`<iframe>` などを使う資料はスクリプトを止めて開きます。右上に稲妻アイコン（「この資料を信頼して操作を有効にする」）が出ていれば、信頼できる資料の場合のみタップしてください（その表示中のみ有効、再読み込みで再確認）。外部通信・外部画像・入れ子フレーム・WebRTC はどの場合も使えないため、それらに依存する資料は動きません。 |
| 自動実行で問題が起きた | `npx wrangler rollback --config src/workers/viewer/wrangler.production.jsonc` で閲覧用 Worker を直前の版へ戻せます（`npx wrangler deployments list --config src/workers/viewer/wrangler.production.jsonc` で版を確認）。 |
| `429 Rate limit exceeded` が返る | Workers Rate Limiting（全体 60 req/60s・書き込み 20 req/60s）に達しています。1 分ほど待って再試行してください。 |
| ローカル開発で `Missing Host header` や `403` になる | `createMcpHandler` の DNS リバインディング保護が `Host` / `Origin` を検証しています。`http://127.0.0.1:8789/mcp` または `http://localhost:8789/mcp` を使用してください。 |

</details>

<details>
<summary><strong>想定費用・無料枠の制約</strong>　Cloudflare のサービス別の目安</summary>

## 想定費用・無料枠の制約

サンプルをローカルで試すだけなら Cloudflare へのデプロイは不要です。本番の費用は契約プラン、保存量、閲覧・検索回数などで変わります。独自ドメインの取得・更新費用も確認してください。

- [Workers](https://developers.cloudflare.com/workers/platform/pricing/) では 3 つの Worker のリクエストと CPU 使用量、日次のゴミ箱処理が対象です。
- [R2](https://developers.cloudflare.com/r2/pricing/) には HTML と PDF の原本を保存します。ゴミ箱内の資料も完全削除まで容量を使います。
- [D1](https://developers.cloudflare.com/d1/platform/pricing/) では、保存量に加えて本文検索などで読み取る行数や書き込み行数を確認します。

</details>

## 関連ドキュメント・ライセンス

- [AGENTS.md](AGENTS.md) — コーディングエージェント向けの開発ガイド・セキュリティ不変条件
- [docs/requirements.md](docs/requirements.md) — 企画書・スコープ定義
- [docs/software-requirements.md](docs/software-requirements.md) — ソフトウェア要件・受け入れ条件
- [docs/software-stack.md](docs/software-stack.md) — 技術構成・隔離設計
- [docs/mcp-portal-operations.md](docs/mcp-portal-operations.md) — Cloudflare MCP Server Portal（`mcp.example.com`）の運用・クライアント接続・新規 MCP 追加・認証情報ローテーション手順
- [docs/verification-checklist.md](docs/verification-checklist.md) — ローカルと本番の確認項目

### ライセンス

[HTML共有くん](https://github.com/minorun365/html-share)（Apache License 2.0）の UI・light テーマ・モバイル対応を再利用しています。

Apache License 2.0（[LICENSE](LICENSE) および [NOTICE](NOTICE) を参照してください）。

管理画面のフォントは [Zen Maru Gothic](fonts/OFL-ZenMaruGothic.txt) と [Quicksand](fonts/OFL-Quicksand.txt) をもとにしたサブセットです（SIL Open Font License 1.1）。[生成手順](scripts/subset-fonts.py)で作成した WOFF2 を管理用 Worker から配信します。
