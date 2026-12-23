// Work Update review panel. Builds the form from the draft with DOM APIs only (textContent / value), never
// innerHTML, so nothing in a prompt or result can become markup. Talks to the extension through postMessage.
(function () {
  'use strict';
  const vscode = acquireVsCodeApi();
  const app = document.getElementById('app');

  function el(tag, attrs, children) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (k === 'text') e.textContent = v;
      else if (k === 'value') e.value = v;
      else if (k === 'checked') e.checked = v;
      else if (k === 'className') e.className = v;
      else e.setAttribute(k, v);
    }
    for (const c of children || []) if (c) e.appendChild(c);
    return e;
  }

  function fileText(f) {
    return f.path + ' (' + f.change + ' +' + f.added + '/\u2212' + f.removed + (f.symbols && f.symbols.length ? ', ' + f.symbols.join(', ') : '') + ')';
  }

  function checkText(c) {
    if (c.kind === 'test') return 'test ' + c.ref + (c.passed === null ? '' : c.passed ? ': passed' : ': FAILED');
    return 'commit ' + c.ref.slice(0, 10);
  }

  function lines(text) {
    return text.split('\n').map(function (l) { return l.trim(); }).filter(Boolean);
  }

  let status;

  function render(d) {
    const p = d.payload;
    app.textContent = '';
    status = el('p', { className: 'status', role: 'status' });
    const headline = el('input', { type: 'text', id: 'headline', maxlength: '200', value: p.headline || '' });
    const prompts = el('input', { type: 'checkbox', id: 'prompts', checked: p.includePrompts });
    const note = el('textarea', { id: 'note', rows: '3', maxlength: '2000', value: p.note || '' });

    app.appendChild(el('h1', { text: 'Work Update for ' + d.projectName }));
    app.appendChild(el('p', { className: 'muted', text: 'Covers ' + (d.rangeFrom ? d.rangeFrom.slice(0, 16).replace('T', ' ') + ' to ' : 'everything up to ') + d.rangeTo.slice(0, 16).replace('T', ' ') + '. Edit anything, untick what you don\u2019t want to share, then publish. Code is removed again when you publish.' }));
    app.appendChild(el('label', { for: 'headline', text: 'Headline' }));
    app.appendChild(headline);
    app.appendChild(el('label', { className: 'inline' }, [prompts, document.createTextNode(' Include what I asked (my prompts)')]));
    app.appendChild(el('label', { for: 'note', text: 'Note to the team (optional)' }));
    app.appendChild(note);

    const items = [];
    if (p.items.length === 0) app.appendChild(el('p', { className: 'muted', text: 'No prompts recorded since your last Update. You can still publish a note.' }));
    p.items.forEach(function (it, i) {
      const keep = el('input', { type: 'checkbox', checked: true, 'aria-label': 'Include item ' + (i + 1) });
      const asked = el('textarea', { rows: '3', maxlength: '4000', value: it.asked || '', 'aria-label': 'What was asked, item ' + (i + 1) });
      const result = el('textarea', { rows: '3', maxlength: '600', value: it.result || '', 'aria-label': 'What happened, item ' + (i + 1) });
      const box = el('section', { className: 'item' }, [
        el('div', { className: 'item-head' }, [el('label', { className: 'inline' }, [keep, document.createTextNode(' Item ' + (i + 1) + ' \u00b7 ' + it.agent + ' \u00b7 ' + it.at.slice(0, 16).replace('T', ' '))])]),
        el('label', { text: 'Asked' }), asked,
        el('label', { text: 'Result' }), result,
        it.codeRemoved ? el('p', { className: 'muted', text: 'Code was removed from this item.' }) : null,
        it.files.length ? el('p', { className: 'muted', text: 'Files: ' + it.files.map(fileText).join('; ') }) : null,
        it.checks.length ? el('p', { className: 'muted', text: 'Checks: ' + it.checks.map(checkText).join('; ') }) : null,
      ]);
      keep.addEventListener('change', function () { box.classList.toggle('dropped', !keep.checked); });
      prompts.addEventListener('change', function () { asked.disabled = !prompts.checked; });
      asked.disabled = !p.includePrompts;
      items.push({ n: i + 1, keep: keep, asked: asked, result: result });
      app.appendChild(box);
    });

    const done = el('textarea', { rows: '2', value: p.summary.tasks_done.join('\n') });
    const open = el('textarea', { rows: '2', value: p.summary.tasks_open.join('\n') });
    const blockers = el('textarea', { rows: '2', value: p.summary.blockers.join('\n') });
    app.appendChild(el('h2', { text: 'Summary (one per line)' }));
    app.appendChild(el('label', { text: 'Done' })); app.appendChild(done);
    app.appendChild(el('label', { text: 'Still open' })); app.appendChild(open);
    app.appendChild(el('label', { text: 'Blockers' })); app.appendChild(blockers);

    const publish = el('button', { type: 'button', className: 'primary', text: 'Publish\u2026' });
    const refresh = el('button', { type: 'button', text: 'Rebuild draft' });
    const discard = el('button', { type: 'button', text: 'Discard draft' });
    const cancel = el('button', { type: 'button', text: 'Close' });
    app.appendChild(el('div', { className: 'actions' }, [publish, refresh, discard, cancel]));
    app.appendChild(status);

    publish.addEventListener('click', function () {
      status.textContent = '';
      vscode.postMessage({
        type: 'publish',
        edits: {
          headline: headline.value,
          includePrompts: prompts.checked,
          note: note.value,
          items: items.filter(function (x) { return x.keep.checked; }).map(function (x) {
            return { n: x.n, asked: prompts.checked ? x.asked.value : null, result: x.result.value };
          }),
          summary: { tasks_done: lines(done.value), tasks_open: lines(open.value), blockers: lines(blockers.value) },
        },
      });
    });
    refresh.addEventListener('click', function () { vscode.postMessage({ type: 'refresh' }); });
    discard.addEventListener('click', function () { vscode.postMessage({ type: 'discard' }); });
    cancel.addEventListener('click', function () { vscode.postMessage({ type: 'cancel' }); });
  }

  window.addEventListener('message', function (e) {
    const m = e.data;
    if (!m || typeof m !== 'object') return;
    if (m.type === 'draft') render(m.draft);
    else if (m.type === 'error') {
      if (status) status.textContent = m.message;
      else { app.textContent = ''; app.appendChild(el('p', { className: 'error', text: m.message })); }
    } else if (m.type === 'published' && status) status.textContent = 'Published ' + m.ref + '.';
  });

  vscode.postMessage({ type: 'ready' });
})();
