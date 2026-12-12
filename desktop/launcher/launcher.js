// Foundry launcher: the first screen of the desktop app. Talks to the main
// process only through window.foundryDesktop (see src/preload.ts). Every
// piece of dynamic text is inserted with textContent.

'use strict';

(() => {
  const api = window.foundryDesktop;
  const $ = (id) => document.getElementById(id);
  let state = null;
  let busy = false;

  function showError(message) {
    $('error-text').textContent = message;
    $('error').hidden = false;
  }

  function clearError() {
    $('error').hidden = true;
  }

  /** Strips the "Error invoking remote method …:" prefix Electron puts on a rejected call. */
  function reason(err) {
    const text = err && err.message ? err.message : String(err);
    return text.replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
  }

  function setBusy(on, label) {
    busy = on;
    const gitMissing = !state || !state.prereqs.git.found;
    $('demo-btn').disabled = on || gitMissing;
    $('open-btn').disabled = on || !state;
    $('demo-btn').textContent = on && label === 'demo' ? 'Starting the demo…' : 'Try the demo';
    $('open-btn').textContent = on && label === 'open' ? 'Opening…' : 'Open a repository…';
    for (const el of document.querySelectorAll('.recent-open')) el.disabled = on || el.dataset.exists !== 'true';
  }

  function ago(ms) {
    const minutes = Math.floor((Date.now() - ms) / 60000);
    if (minutes < 1) return 'just now';
    if (minutes < 60) return minutes === 1 ? '1 minute ago' : minutes + ' minutes ago';
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return hours === 1 ? '1 hour ago' : hours + ' hours ago';
    const days = Math.floor(hours / 24);
    if (days < 30) return days === 1 ? 'yesterday' : days + ' days ago';
    return new Date(ms).toLocaleDateString();
  }

  function renderPrereqs() {
    const { git, claude } = state.prereqs;
    const windows = state.platform === 'win32';

    $('prereq-git').dataset.state = git.found ? 'found' : 'missing';
    $('git-chip').textContent = git.found ? 'Installed' : 'Not installed';
    $('git-text').textContent = git.found
      ? (git.version || 'Found') + '.'
      : 'Foundry needs Git for everything it does, the demo included. Install it (the default options are fine), then press “Check again”.';
    $('git-link').textContent = windows ? 'Get Git for Windows' : 'Get Git';
    $('git-link').hidden = git.found;

    $('prereq-claude').dataset.state = claude.found ? 'found' : 'optional';
    $('claude-chip').textContent = claude.found ? 'Installed' : 'Not found';
    $('claude-text').textContent = claude.found
      ? 'Found. It also has to be signed in: if you have not used it yet, open a terminal, run “claude” once and follow the sign-in.'
      : 'Needed to work on your own repositories: it is the agent that writes and reviews the code. The demo works without it. Install it, then run “claude” once in a terminal to sign in.';
    $('claude-link').hidden = claude.found;

    $('prereq-hint').hidden = git.found && claude.found;

    const note = $('demo-note');
    note.hidden = git.found;
    note.textContent = git.found ? ''
      : 'The demo cannot start yet: it needs Git, which is not installed on this computer. See “This computer” below.';
    const openNote = $('open-note');
    openNote.hidden = git.found;
    openNote.textContent = git.found ? '' : 'Opening a repository needs Git as well.';
  }

  function renderRecents() {
    const list = $('recents');
    list.replaceChildren();
    $('recent-empty').hidden = state.recents.length > 0;
    for (const recent of state.recents) {
      const item = document.createElement('li');
      item.className = 'recent';

      const open = document.createElement('button');
      open.type = 'button';
      open.className = 'recent-open';
      open.dataset.exists = String(recent.exists);
      open.disabled = !recent.exists;
      const name = document.createElement('span');
      name.className = 'recent-name';
      name.textContent = recent.name;
      const path = document.createElement('span');
      path.className = 'recent-path mono';
      // An isolate keeps the right-aligned ellipsis from reordering the path's punctuation.
      const bdi = document.createElement('bdi');
      bdi.textContent = recent.path;
      path.append(bdi);
      path.title = recent.path;
      const when = document.createElement('span');
      when.className = 'recent-when';
      when.textContent = recent.exists ? 'Opened ' + ago(recent.openedAt) : 'This folder no longer exists';
      open.append(name, path, when);
      open.addEventListener('click', () => { void openPath(recent.path); });

      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'recent-remove';
      remove.title = 'Remove from this list (the repository is not touched)';
      remove.setAttribute('aria-label', 'Remove ' + recent.name + ' from the list');
      remove.textContent = '×';
      remove.addEventListener('click', async () => {
        try {
          await api.removeRecent(recent.path);
          await refresh();
        } catch (err) {
          showError(reason(err));
        }
      });

      item.append(open, remove);
      list.append(item);
    }
  }

  async function refresh() {
    try {
      state = await api.getState();
    } catch (err) {
      showError('Foundry could not check this computer: ' + reason(err));
      return;
    }
    $('version').textContent = 'Foundry ' + state.version;
    renderPrereqs();
    renderRecents();
    setBusy(busy);
    document.body.dataset.ready = 'true';
    if (state.pending) await handleInspection(state.pending);
  }

  // ------------------------------------------------------------- opening

  async function open(path, init, trust) {
    clearError();
    setBusy(true, 'open');
    try {
      const result = await api.open(path, trust ? { init, trust } : { init });
      // On success the window is already loading the factory.
      if (!result.ok) showError(result.error);
    } catch (err) {
      showError(reason(err));
    } finally {
      setBusy(false);
    }
  }

  async function openPath(path) {
    if (busy) return;
    clearError();
    setBusy(true, 'open');
    let inspection;
    try {
      inspection = await api.inspect(path);
    } catch (err) {
      showError(reason(err));
      return;
    } finally {
      setBusy(false);
    }
    await handleInspection(inspection);
  }

  function handleInspection(inspection) {
    if (!inspection) return Promise.resolve();
    // Straight in only when there is nothing to say and nothing to confirm.
    if (inspection.status === 'ready' && inspection.warnings.length === 0 && !inspection.trust) {
      return open(inspection.root, false);
    }
    showConfirm(inspection);
    return Promise.resolve();
  }

  let confirmAction = null;

  function showConfirm(inspection) {
    const dialog = $('confirm');
    const problem = inspection.status === 'problem';
    const init = inspection.status === 'needs-init';
    $('confirm-title').textContent = problem ? 'This folder cannot be opened'
      : init ? 'Set up a factory in “' + inspection.name + '”?'
        : 'Open “' + inspection.name + '”?';
    $('confirm-path').textContent = inspection.root || inspection.path;
    $('confirm-problem').hidden = !problem;
    $('confirm-problem').textContent = problem ? inspection.problem : '';

    $('confirm-plan').hidden = !init;
    if (init) {
      const plan = inspection.plan;
      $('plan-file').textContent = plan.configFile;
      $('plan-line').textContent = plan.stations.map((s) => s.title).join(' → ');
      $('plan-branch').textContent = plan.baseBranch;
      $('plan-verify').textContent = plan.verifyCommands.length
        ? 'Every change must pass: ' + plan.verifyCommands.join(', ')
        : 'No test command was detected in this repository.';
    }

    // A factory whose settings this computer has not confirmed: show what they would run.
    const trust = problem ? null : inspection.trust;
    $('confirm-trust').hidden = !trust;
    if (trust) {
      $('trust-intro').textContent = 'A factory runs the commands in its settings on this computer, with your permissions. '
        + 'Foundry has not opened these settings before (or they have changed since). They would run:';
      $('trust-tracked').hidden = !trust.tracked;
      const list = $('trust-commands');
      list.replaceChildren();
      for (const c of trust.commands) {
        const item = document.createElement('li');
        item.textContent = c.station + ': ' + c.command;
        list.append(item);
      }
      for (const text of trust.programs) {
        const item = document.createElement('li');
        item.textContent = 'runner ' + text;
        list.append(item);
      }
      const count = trust.commands.length + trust.programs.length;
      list.hidden = count === 0;
      $('trust-none').hidden = count !== 0;
      const orders = $('trust-orders');
      orders.hidden = trust.pendingOrders === 0;
      orders.textContent = trust.pendingOrders === null
        ? 'The factory’s database could not be checked; work orders waiting in it would start as soon as it is opened.'
        : trust.pendingOrders === 1 ? '1 work order is already waiting in this factory and starts as soon as it is opened.'
          : trust.pendingOrders + ' work orders are already waiting in this factory and start as soon as it is opened.';
    }

    const warnings = $('confirm-warnings');
    warnings.replaceChildren();
    warnings.hidden = inspection.warnings.length === 0;
    for (const text of inspection.warnings) {
      const item = document.createElement('li');
      item.textContent = text;
      warnings.append(item);
    }

    $('confirm-ok').hidden = problem;
    $('confirm-ok').textContent = init ? 'Create factory and open' : trust ? 'Trust and open' : 'Open anyway';
    $('confirm-cancel').textContent = problem ? 'Close' : 'Cancel';
    confirmAction = problem ? null : () => open(inspection.root, init, trust ? inspection.configHash : null);
    if (!dialog.open) dialog.showModal();
    // Cancel is the safe default when commands from elsewhere are about to be accepted.
    (problem || trust ? $('confirm-cancel') : $('confirm-ok')).focus();
  }

  $('confirm-cancel').addEventListener('click', () => { $('confirm').close(); });
  $('confirm-ok').addEventListener('click', () => {
    const action = confirmAction;
    $('confirm').close();
    if (action) void action();
  });
  $('confirm').addEventListener('close', () => { confirmAction = null; });

  // ------------------------------------------------------------- buttons

  $('demo-btn').addEventListener('click', async () => {
    if (busy) return;
    clearError();
    setBusy(true, 'demo');
    try {
      const result = await api.startDemo();
      if (!result.ok) showError('The demo could not start: ' + result.error);
    } catch (err) {
      showError('The demo could not start: ' + reason(err));
    } finally {
      setBusy(false);
    }
  });

  $('open-btn').addEventListener('click', async () => {
    if (busy) return;
    clearError();
    setBusy(true, 'open');
    let inspection;
    try {
      inspection = await api.chooseRepo();
    } catch (err) {
      showError(reason(err));
      return;
    } finally {
      setBusy(false);
    }
    await handleInspection(inspection);
  });

  $('recheck-btn').addEventListener('click', async () => {
    const button = $('recheck-btn');
    button.disabled = true;
    try {
      await refresh();
    } finally {
      button.disabled = false;
    }
  });

  const link = (id, name) => $(id).addEventListener('click', () => {
    api.openLink(name).catch((err) => showError(reason(err)));
  });
  link('git-link', 'git');
  link('claude-link', 'claude');
  link('repo-link', 'repo');

  $('error-dismiss').addEventListener('click', clearError);

  api.onRefresh(() => { void refresh(); });
  void refresh();
})();
