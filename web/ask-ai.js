/** Shared by the admin console and the viewer shell (outside the document sandbox). */
(() => {
  // Official service marks as inline SVG paths (simple-icons, CC0): the viewer shell CSP allows no external images.
  const mark = (d, fill, defs = '') => `<svg viewBox="0 0 24 24" aria-hidden="true">${defs}<path fill="${fill}" d="${d}"/></svg>`;
  const providers = [
    {
      name: 'ChatGPT', url: 'https://chatgpt.com/', promptParam: 'prompt',
      icon: mark('M22.2819 9.8211a5.9847 5.9847 0 0 0-.5157-4.9108 6.0462 6.0462 0 0 0-6.5098-2.9A6.0651 6.0651 0 0 0 4.9807 4.1818a5.9847 5.9847 0 0 0-3.9977 2.9 6.0462 6.0462 0 0 0 .7427 7.0966 5.98 5.98 0 0 0 .511 4.9107 6.051 6.051 0 0 0 6.5146 2.9001A5.9847 5.9847 0 0 0 13.2599 24a6.0557 6.0557 0 0 0 5.7718-4.2058 5.9894 5.9894 0 0 0 3.9977-2.9001 6.0557 6.0557 0 0 0-.7475-7.0729zm-9.022 12.6081a4.4755 4.4755 0 0 1-2.8764-1.0408l.1419-.0804 4.7783-2.7582a.7948.7948 0 0 0 .3927-.6813v-6.7369l2.02 1.1686a.071.071 0 0 1 .038.052v5.5826a4.504 4.504 0 0 1-4.4945 4.4944zm-9.6607-4.1254a4.4708 4.4708 0 0 1-.5346-3.0137l.142.0852 4.783 2.7582a.7712.7712 0 0 0 .7806 0l5.8428-3.3685v2.3324a.0804.0804 0 0 1-.0332.0615L9.74 19.9502a4.4992 4.4992 0 0 1-6.1408-1.6464zM2.3408 7.8956a4.485 4.485 0 0 1 2.3655-1.9728V11.6a.7664.7664 0 0 0 .3879.6765l5.8144 3.3543-2.0201 1.1685a.0757.0757 0 0 1-.071 0l-4.8303-2.7865A4.504 4.504 0 0 1 2.3408 7.872zm16.5963 3.8558L13.1038 8.364 15.1192 7.2a.0757.0757 0 0 1 .071 0l4.8303 2.7913a4.4944 4.4944 0 0 1-.6765 8.1042v-5.6772a.79.79 0 0 0-.407-.667zm2.0107-3.0231l-.142-.0852-4.7735-2.7818a.7759.7759 0 0 0-.7854 0L9.409 9.2297V6.8974a.0662.0662 0 0 1 .0284-.0615l4.8303-2.7866a4.4992 4.4992 0 0 1 6.6802 4.66zM8.3065 12.863l-2.02-1.1638a.0804.0804 0 0 1-.038-.0567V6.0742a4.4992 4.4992 0 0 1 7.3757-3.4537l-.142.0805L8.704 5.459a.7948.7948 0 0 0-.3927.6813zm1.0976-2.3654l2.602-1.4998 2.6069 1.4998v2.9994l-2.5974 1.4997-2.6067-1.4997Z', 'currentColor'),
    },
    {
      name: 'Gemini', url: 'https://gemini.google.com/app', hint: 'プロンプト文をクリップボードに<wbr>コピーします',
      icon: mark('M11.04 19.32Q12 21.51 12 24q0-2.49.93-4.68.96-2.19 2.58-3.81t3.81-2.55Q21.51 12 24 12q-2.49 0-4.68-.93a12.3 12.3 0 0 1-3.81-2.58 12.3 12.3 0 0 1-2.58-3.81Q12 2.49 12 0q0 2.49-.96 4.68-.93 2.19-2.55 3.81a12.3 12.3 0 0 1-3.81 2.58Q2.49 12 0 12q2.49 0 4.68.96 2.19.93 3.81 2.55t2.55 3.81', 'url(#ask-gemini-grad)',
        '<defs><linearGradient id="ask-gemini-grad" x1="0" y1="24" x2="24" y2="0" gradientUnits="userSpaceOnUse">'
        + '<stop offset="0" stop-color="#1c7dff"/><stop offset=".52" stop-color="#9177c7"/><stop offset="1" stop-color="#ca6673"/></linearGradient></defs>'),
    },
    {
      name: 'Claude', url: 'https://claude.ai/new', promptParam: 'q',
      icon: mark('m4.7144 15.9555 4.7174-2.6471.079-.2307-.079-.1275h-.2307l-.7893-.0486-2.6956-.0729-2.3375-.0971-2.2646-.1214-.5707-.1215-.5343-.7042.0546-.3522.4797-.3218.686.0608 1.5179.1032 2.2767.1578 1.6514.0972 2.4468.255h.3886l.0546-.1579-.1336-.0971-.1032-.0972L6.973 9.8356l-2.55-1.6879-1.3356-.9714-.7225-.4918-.3643-.4614-.1578-1.0078.6557-.7225.8803.0607.2246.0607.8925.686 1.9064 1.4754 2.4893 1.8336.3643.3035.1457-.1032.0182-.0728-.164-.2733-1.3539-2.4467-1.445-2.4893-.6435-1.032-.17-.6194c-.0607-.255-.1032-.4674-.1032-.7285L6.287.1335 6.6997 0l.9957.1336.419.3642.6192 1.4147 1.0018 2.2282 1.5543 3.0296.4553.8985.2429.8318.091.255h.1579v-.1457l.1275-1.706.2368-2.0947.2307-2.6957.0789-.7589.3764-.9107.7468-.4918.5828.2793.4797.686-.0668.4433-.2853 1.8517-.5586 2.9021-.3643 1.9429h.2125l.2429-.2429.9835-1.3053 1.6514-2.0643.7286-.8196.85-.9046.5464-.4311h1.0321l.759 1.1293-.34 1.1657-1.0625 1.3478-.8804 1.1414-1.2628 1.7-.7893 1.36.0729.1093.1882-.0183 2.8535-.607 1.5421-.2794 1.8396-.3157.8318.3886.091.3946-.3278.8075-1.967.4857-2.3072.4614-3.4364.8136-.0425.0304.0486.0607 1.5482.1457.6618.0364h1.621l3.0175.2247.7892.522.4736.6376-.079.4857-1.2142.6193-1.6393-.3886-3.825-.9107-1.3113-.3279h-.1822v.1093l1.0929 1.0686 2.0035 1.8092 2.5075 2.3314.1275.5768-.3218.4554-.34-.0486-2.2039-1.6575-.85-.7468-1.9246-1.621h-.1275v.17l.4432.6496 2.3436 3.5214.1214 1.0807-.17.3521-.6071.2125-.6679-.1214-1.3721-1.9246L14.38 17.959l-1.1414-1.9428-.1397.079-.674 7.2552-.3156.3703-.7286.2793-.6071-.4614-.3218-.7468.3218-1.4753.3886-1.9246.3157-1.53.2853-1.9004.17-.6314-.0121-.0425-.1397.0182-1.4328 1.9672-2.1796 2.9446-1.7243 1.8456-.4128.164-.7164-.3704.0667-.6618.4008-.5889 2.386-3.0357 1.4389-1.882.929-1.0868-.0062-.1579h-.0546l-6.3385 4.1164-1.1293.1457-.4857-.4554.0608-.7467.2307-.2429 1.9064-1.3114Z', '#d97757'),
    },
  ];

  function buildPrompt(doc, provider) {
    const connector = provider === 'ChatGPT' ? '@my-library-mcp ' : '';
    const tool = provider === 'ChatGPT' ? 'get_document' : 'my-library-mcp の get_document';
    const instructions = [
      `${connector}My Library の資料について質問です。まず ${tool} ツール（document_id: "${doc.id}"）で本文を取得し、内容を把握してから答えてください。`,
    ];
    if (provider !== 'ChatGPT') {
      instructions.push('ツールを利用できない場合は、本文を貼り付けるよう依頼してください。');
    }
    return [
      ...instructions,
      `タイトル: ${doc.title}`,
      `プロジェクト: ${doc.projectName}`,
      `URL: ${doc.viewerUrl}`,
      '',
      '質問: ',
    ].join('\n');
  }

  function choose(doc) {
    const dialog = document.createElement('dialog');
    dialog.className = 'ask-dialog';
    dialog.setAttribute('aria-labelledby', 'ask-dialog-title');
    dialog.tabIndex = -1;
    dialog.innerHTML = `
      <style>
        .ask-dialog { --ask-panel: #fff; --ask-ink: #152c49; --ask-sub: #526682; --ask-faint: #637a9b; --ask-line: #e4ebf4; --ask-line-strong: #ccdaee; --ask-hover: #edf3fc; --ask-tile: #e1eeff; --ask-accent: #105fc9; --ask-field: #f1f5fb;
          width: min(25rem, calc(100vw - 2rem)); box-sizing: border-box; padding: 0; border: 0; border-radius: 1.35rem; background: var(--ask-panel); color: var(--ask-ink); font: inherit; box-shadow: 0 0 0 1px var(--ask-line), 0 2px 6px #14141314, 0 28px 64px -16px #152c4947; overflow: auto; overscroll-behavior: contain; }
        .ask-dialog[open] { animation: ask-in .2s cubic-bezier(.2, .8, .2, 1); }
        .ask-dialog:focus { outline: none; }
        .ask-dialog::backdrop { background: rgba(13, 28, 49, .35); }
        @keyframes ask-in { from { opacity: 0; transform: translateY(8px) scale(.98); } }
        @media (max-width: 40rem) {
          .ask-dialog { width: 100%; max-width: 100%; max-height: 90dvh; margin: auto auto 0; border-radius: 1.35rem 1.35rem 0 0; padding-bottom: env(safe-area-inset-bottom); }
          .ask-close { width: 44px; height: 44px; }
        }
        @media (prefers-reduced-motion: reduce) { .ask-dialog[open] { animation: none; } }
        .ask-head { display: flex; align-items: flex-start; gap: .75rem; padding: 1.35rem 1.35rem 0; }
        .ask-head > div { flex: 1; min-width: 0; }
        .ask-dialog h2 { margin: 0; font-size: 1.05rem; font-weight: 700; letter-spacing: .01em; }
        .ask-dialog p { margin: .3rem 0 0; color: var(--ask-sub); font-size: .8rem; line-height: 1.6; }
        .ask-close { flex: none; display: grid; place-items: center; width: 32px; height: 32px; margin: -.35rem -.45rem 0 0; padding: 0; border: 0; border-radius: 50%; background: transparent; color: var(--ask-sub); cursor: pointer; transition: background .15s, color .15s; }
        .ask-close:hover { background: var(--ask-tile); color: var(--ask-ink); }
        .ask-close svg { width: 18px; height: 18px; }
        .ask-options { display: grid; margin: 1.1rem 1.35rem 1.35rem; border-radius: 1rem; box-shadow: inset 0 0 0 1px var(--ask-line-strong); overflow: hidden; }
        .ask-option { position: relative; display: flex; align-items: center; gap: .85rem; width: 100%; min-height: 64px; margin: 0; padding: .7rem .95rem .7rem .75rem; border: 0; background: transparent; color: inherit; text-align: left; cursor: pointer; font: inherit; transition: background .15s; }
        .ask-option + .ask-option::before { content: ""; position: absolute; top: 0; right: 0; left: 4.1rem; border-top: 1px solid var(--ask-line); }
        .ask-option:hover { background: var(--ask-hover); }
        .ask-option:active { background: var(--ask-tile); }
        .ask-option:focus-visible { outline: 2px solid var(--ask-accent); outline-offset: -2px; border-radius: 1rem; }
        .ask-close:focus-visible { outline: 2px solid var(--ask-accent); outline-offset: 2px; }
        .ask-icon { flex: none; display: grid; place-items: center; width: 40px; height: 40px; border-radius: .75rem; background: var(--ask-tile); color: var(--ask-ink); box-shadow: inset 0 0 0 1px var(--ask-line); }
        .ask-icon svg { width: 21px; height: 21px; }
        .ask-text { flex: 1; min-width: 0; display: grid; gap: .12rem; }
        .ask-name { font-weight: 650; font-size: .95rem; letter-spacing: .005em; }
        .ask-hint { color: var(--ask-sub); font-size: .74rem; line-height: 1.45; word-break: keep-all; }
        .ask-go { flex: none; width: 16px; height: 16px; color: var(--ask-faint); transition: color .15s, transform .15s; }
        .ask-option:hover .ask-go { color: var(--ask-accent); transform: translate(1px, -1px); }
        .ask-copy { margin: 1rem 1.35rem 1.35rem; }
        .ask-dialog textarea { display: block; box-sizing: border-box; width: 100%; padding: .75rem .85rem; border: 1px solid var(--ask-line-strong); border-radius: .8rem; background: var(--ask-field); color: inherit; font: inherit; font-size: .82rem; line-height: 1.6; resize: vertical; }
        .ask-dialog textarea:focus { outline: 0; border-color: var(--ask-accent); box-shadow: 0 0 0 3px var(--ask-tile); }
        @media (prefers-color-scheme: dark) {
          .ask-dialog { --ask-panel: #1d2a40; --ask-ink: #eff6ff; --ask-sub: #b7c8da; --ask-faint: #9cb2d2; --ask-line: #304057; --ask-line-strong: #465a77; --ask-hover: #283851; --ask-tile: #233e62; --ask-accent: #85c0ff; --ask-field: #111b2c;
            box-shadow: 0 0 0 1px var(--ask-line-strong), 0 28px 64px -16px #000000b3; }
          .ask-dialog::backdrop { background: rgba(0, 0, 0, .58); }
        }
      </style>
      <div class="ask-head">
        <div>
          <h2 id="ask-dialog-title">質問先を選択</h2>
          <p>選んだサービスを新しいタブで開きます。</p>
        </div>
        <button type="button" class="ask-close" aria-label="閉じる" title="閉じる"><svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg></button>
      </div>
      <div class="ask-options"></div>`;
    const options = dialog.querySelector('.ask-options');
    for (const provider of providers) {
      const button = document.createElement('button');
      const key = provider.name.toLowerCase();
      button.type = 'button';
      button.className = 'ask-option';
      button.setAttribute('aria-label', provider.name);
      if (provider.hint) button.setAttribute('aria-describedby', `ask-hint-${key}`);
      const hint = provider.hint ? `<span class="ask-hint" id="ask-hint-${key}">${provider.hint}</span>` : '';
      button.innerHTML = `<span class="ask-icon">${provider.icon}</span>`
        + `<span class="ask-text"><span class="ask-name">${provider.name}</span>${hint}</span>`
        + '<svg class="ask-go" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M7 17L17 7M9 7h8v8"/></svg>';
      button.addEventListener('click', async () => {
        const prompt = buildPrompt(doc, provider.name);
        const url = new URL(provider.url);
        if (provider.promptParam) url.searchParams.set(provider.promptParam, prompt);

        // Start both operations within the provider click's user activation.
        const copied = navigator.clipboard?.writeText(prompt);
        window.open(url.href, '_blank', 'noopener,noreferrer');
        if (copied && await copied.then(() => true, () => false)) {
          dialog.close();
          return;
        }
        dialog.querySelector('h2').textContent = '質問文をコピー';
        dialog.querySelector('p').textContent = `次の文をコピーして、${provider.name} の入力欄に貼り付けてください。`;
        const field = document.createElement('textarea');
        field.readOnly = true;
        field.rows = 6;
        field.setAttribute('aria-label', '質問文');
        field.value = prompt;
        options.className = 'ask-copy';
        options.replaceChildren(field);
        field.focus();
        field.select();
      });
      options.append(button);
    }
    // Keep the console's page-level shortcuts from handling keystrokes inside the modal.
    dialog.addEventListener('keydown', event => event.stopPropagation());
    dialog.querySelector('.ask-close').addEventListener('click', () => dialog.close());
    dialog.addEventListener('close', () => dialog.remove(), { once: true });
    document.body.append(dialog);
    dialog.showModal();
    // Start focus on the dialog itself so no option or the close button looks preselected.
    dialog.focus();
  }

  window.MyLibraryAskAI = { choose };
})();
