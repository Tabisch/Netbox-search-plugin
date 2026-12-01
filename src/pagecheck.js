// Content script: for pages opened by IP address, looks the address up in
// NetBox. If it's documented, a small note links to the entry; if it's
// missing but lies in a known prefix, a banner offers to document it.
// Only registered when "Offer to document IP addresses you browse to" is on.

(() => {
  // Only IPv4 and [IPv6] hosts; the background worker validates further.
  const isIpHost = /^(\d{1,3}(\.\d{1,3}){3}|\[[0-9a-f:.]+\])$/i.test(location.hostname);
  if (!isIpHost || window.__netboxSearchPageCheck || window.top !== window) {
    return;
  }
  window.__netboxSearchPageCheck = true;

  // A documented page's note fades out on its own; the offer stays.
  const FOUND_VISIBLE_MS = 8000;

  const STYLE = `
    :host { all: initial; }
    .card {
      position: fixed;
      z-index: 2147483647;
      right: 16px;
      bottom: 16px;
      width: 340px;
      max-width: calc(100vw - 32px);
      box-sizing: border-box;
      padding: 10px 12px;
      font: 13px/1.4 system-ui, -apple-system, "Segoe UI", sans-serif;
      color: #1f2328;
      background: #fff;
      border: 1px solid #d1d9e0;
      border-radius: 8px;
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.18);
      transition: opacity 0.3s;
    }
    .card.fade { opacity: 0; }
    .head { display: flex; justify-content: space-between; gap: 8px; color: #59636e; font-size: 12px; margin-bottom: 4px; }
    .question { font-weight: 600; margin-bottom: 2px; }
    .detail { color: #59636e; font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .title { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    a { color: #007c89; text-decoration: none; }
    a:hover { text-decoration: underline; }
    ul { list-style: none; margin: 0; padding: 0; }
    li + li { margin-top: 4px; }
    li a { display: block; color: inherit; }
    li a:hover { text-decoration: none; }
    li a:hover .title { color: #007c89; }
    .actions { display: flex; gap: 8px; margin-top: 8px; }
    .primary {
      padding: 4px 10px;
      border-radius: 6px;
      background: #007c89;
      color: #fff;
      font-weight: 600;
    }
    .primary:hover { background: #00646f; text-decoration: none; }
    button { all: unset; cursor: pointer; color: #59636e; padding: 4px 2px; }
    button:hover { color: #1f2328; }
    .close { padding: 0 2px; }
    @media (prefers-color-scheme: dark) {
      .card { color: #e6edf3; background: #1b1f24; border-color: #3d444d; }
      .head, .detail, button { color: #9198a1; }
      button:hover { color: #e6edf3; }
      a, li a:hover .title { color: #1fa3b1; }
      .primary { background: #1fa3b1; color: #0d1117; }
      .primary:hover { background: #3bb8c5; }
    }
  `;

  let host = null;

  function hide() {
    host?.remove();
    host = null;
  }

  function el(tag, props = {}, children = []) {
    const node = document.createElement(tag);
    Object.assign(node, props);
    node.append(...children);
    return node;
  }

  function header(data) {
    const close = el("button", { className: "close", textContent: "✕", title: "Close" });
    close.addEventListener("click", hide);
    return el("div", { className: "head" }, [el("span", { textContent: `NetBox · ${data.instanceName}` }), close]);
  }

  function foundCard(data) {
    const items = data.results.map((r) =>
      el("li", {}, [
        el("a", { href: r.url, target: "_blank", rel: "noopener" }, [
          el("div", { className: "title", textContent: r.name ? `${r.display} — ${r.name}` : r.display }),
          el("div", { className: "detail", textContent: r.detail }),
        ]),
      ]),
    );
    return el("div", { className: "card" }, [header(data), el("ul", {}, items)]);
  }

  function missingCard(data) {
    const { create } = data;
    const documentLink = el("a", { className: "primary", href: create.url, target: "_blank", rel: "noopener", textContent: "Document in NetBox" });
    documentLink.addEventListener("click", hide);
    const notNow = el("button", { textContent: "Not now", title: "Don't ask again for this address until Chrome restarts" });
    notNow.addEventListener("click", () => {
      hide();
      try {
        chrome.runtime.sendMessage({ action: "pageCheckDismiss", address: data.address }).catch(() => {});
      } catch {
        // The extension was reloaded or disabled.
      }
    });
    return el("div", { className: "card" }, [
      header(data),
      el("div", { className: "question", textContent: "Do you want to document this IP?" }),
      el("div", { className: "detail", textContent: `${data.address} isn't in NetBox yet.` }),
      el("div", { className: "detail", textContent: [`In ${create.prefix}`, create.detail].filter(Boolean).join(" · ") }),
      el("div", { className: "actions" }, [documentLink, notNow]),
    ]);
  }

  function show(data) {
    hide();
    const card = data.status === "found" ? foundCard(data) : missingCard(data);
    host = el("div");
    const shadow = host.attachShadow({ mode: "closed" });
    shadow.append(el("style", { textContent: STYLE }), card);
    document.documentElement.append(host);

    if (data.status === "found") {
      // Fade out unless the mouse is on the note.
      let timer;
      const start = () => {
        timer = setTimeout(() => {
          card.classList.add("fade");
          setTimeout(() => card.isConnected && card.classList.contains("fade") && hide(), 300);
        }, FOUND_VISIBLE_MS);
      };
      card.addEventListener("mouseenter", () => {
        clearTimeout(timer);
        card.classList.remove("fade");
      });
      card.addEventListener("mouseleave", start);
      start();
    }
  }

  document.addEventListener("keydown", (event) => event.key === "Escape" && hide(), true);

  let reply;
  try {
    reply = chrome.runtime.sendMessage({ action: "pageCheck" });
  } catch {
    // Throws synchronously once the extension was reloaded or disabled.
    return;
  }
  reply.then((data) => {
    if (data?.status === "found" && data.results?.length) {
      show(data);
    } else if (data?.status === "missing" && data.create) {
      show(data);
    }
  }, () => {});
})();
