import { escapeHtml } from './shell.js';
import type { SettingsViewModel } from '../data/settings.js';

export function renderSettings(vm: SettingsViewModel): string {
  const orHasKey = vm.llm.openrouter.hasKey;
  const keyTail = orHasKey ? escapeHtml(vm.llm.openrouter.keyTail ?? '') : '';

  const removeKeyUI = orHasKey ? `
      <div class="remove-key-row">
        <button type="button" id="remove-key-btn">Remove key</button>
      </div>
      <div id="remove-key-confirm" data-key-tail="${keyTail}" hidden>
        <p class="remove-key-hint">Type the last 4 characters of the key (<code>••••${keyTail}</code>) to confirm removal.</p>
        <input id="remove-key-input" type="text" maxlength="4" autocomplete="off" placeholder="${keyTail}">
        <button type="button" id="remove-key-submit" disabled>Remove</button>
        <button type="button" id="remove-key-cancel">Cancel</button>
      </div>` : '';

  // Picker options: visible projects, deduped by display name (hiding a
  // name hides every identity that shares it — repo slug, local alias,
  // worktrees — which is what the eye expects).
  const visibleNames = [...new Set(
    vm.projects.filter((p) => !p.hidden).map((p) => p.name)
  )].sort((a, b) => a.localeCompare(b));
  const hideOptions = visibleNames
    .map((n) => `<option value="${escapeHtml(n)}">${escapeHtml(n)}</option>`)
    .join('');
  const hiddenChips = vm.hiddenProjects
    .map((p) => `
      <span class="hidden-chip" data-pattern="${escapeHtml(p)}">${escapeHtml(p)}<button
        type="button" class="hidden-chip-remove" aria-label="Show ${escapeHtml(p)} again">×</button></span>`)
    .join('');

  const hiddenProjectsUI = `
    <fieldset class="hidden-projects">
      <legend>Hidden projects</legend>
      <p class="hidden-projects-hint">Hidden projects stay in the ledger and keep recording — they're just left off the trail. Matching is by name, so worktrees and local aliases hide together.</p>
      <div class="hidden-chip-row" id="hidden-chip-row">
        ${vm.hiddenProjects.length > 0 ? hiddenChips : '<span class="hidden-none">Nothing hidden.</span>'}
      </div>
      <div class="hide-project-row">
        <label>Hide <select id="hide-project-select">
          <option value="" selected disabled>Choose a project…</option>
          ${hideOptions}
        </select></label>
        <button type="button" id="hide-project-btn" disabled>Hide</button>
      </div>
    </fieldset>`;

  return `
<section class="settings">
  <h1>Settings</h1>
  <fieldset class="appearance">
    <legend>Appearance</legend>
    <p class="appearance-hint">Theme for this device. System follows your OS light/dark setting.</p>
    <label><input type="radio" name="theme-pref" value="system" checked> System</label>
    <label><input type="radio" name="theme-pref" value="light"> Light</label>
    <label><input type="radio" name="theme-pref" value="dark"> Dark</label>
  </fieldset>
  ${hiddenProjectsUI}
  ${renderBudgetFieldset(vm)}
  ${renderAlertsFieldset(vm)}
  <form id="llm-form">
    <fieldset>
      <legend>LLM backend</legend>
      <label><input type="radio" name="backend" value="auto" ${vm.llm.backend === 'auto' ? 'checked' : ''}> Auto</label>
      <label><input type="radio" name="backend" value="ollama" ${vm.llm.backend === 'ollama' ? 'checked' : ''}> Ollama (local, private)</label>
      <label><input type="radio" name="backend" value="openrouter" ${vm.llm.backend === 'openrouter' ? 'checked' : ''}> OpenRouter (cloud)</label>
      <label><input type="radio" name="backend" value="none" ${vm.llm.backend === 'none' ? 'checked' : ''}> Off</label>
    </fieldset>

    <fieldset>
      <legend>Ollama</legend>
      <label>Base URL <input name="ollama.baseUrl" value="${escapeHtml(vm.llm.ollama.baseUrl)}"></label>
      <label>Model    <select name="ollama.model" id="ollama-model-select"><option value="${escapeHtml(vm.llm.ollama.model)}" selected>${escapeHtml(vm.llm.ollama.model)}</option></select></label>
      <button type="button" data-test="ollama">Test</button>
    </fieldset>

    <fieldset>
      <legend>OpenRouter</legend>
      <label>API key  <input name="openrouter.apiKey" type="password" placeholder="${orHasKey ? '••• …' + keyTail : '(none)'}"></label>
      <label>Model    <input name="openrouter.model" value="${escapeHtml(vm.llm.openrouter.model)}"></label>
      <button type="button" data-test="openrouter">Test</button>
      ${removeKeyUI}
    </fieldset>

    <button type="submit">Save</button>
  </form>
  <script src="/static/settings.js"></script>
</section>`;
}

function num(v: number | null): string { return v == null ? '' : String(v); }

// Menu-bar notifications: Claude subscription alerts, each once per window,
// and findings, once per change. Changes apply at the app's next refresh.
function renderAlertsFieldset(vm: SettingsViewModel): string {
  const a = vm.alerts;
  const box = (name: keyof SettingsViewModel['alerts'], label: string, hint: string) =>
    `<label><input type="checkbox" name="${name}" ${a[name] ? 'checked' : ''}> ${label}</label>
      <p class="hidden-projects-hint">${hint}</p>`;
  return `
  <form id="alerts-form">
    <fieldset id="alerts">
      <legend>Alerts</legend>
      <p class="hidden-projects-hint">Menu-bar notifications. Limit alerts come at most once per window.</p>
      ${box('runOut', 'Running out', 'A window would reach 100% before it resets, at your current pace.')}
      ${box('useItOrLoseIt', 'Use it or lose it', 'The week resets within a day with half or more left.')}
      ${box('reset', 'Reset', 'A window you nearly used up has started over.')}
      ${box('findings', 'Findings', 'A finding the menu bar counts is new, grew more severe or came back. High ones as a banner, medium ones quietly, at most one an hour, with no figures or project names.')}
      <button type="submit">Save alerts</button>
    </fieldset>
  </form>`;
}

function renderBudgetFieldset(vm: SettingsViewModel): string {
  const b = vm.budget;
  return `
  <form id="budget-form">
    <fieldset id="budget">
      <legend>Budget</legend>
      <p class="hidden-projects-hint">Monthly spend caps (estimated). Leave a field blank for no cap.</p>
      <label>Monthly budget $ <input name="monthlyBudgetUsd" type="number" min="0" step="1" value="${num(b.monthlyBudgetUsd)}"></label>
      <label>Cycle start day <input name="budgetCycleStartDay" type="number" min="1" max="28" step="1" value="${b.budgetCycleStartDay}"></label>
      <label>Claude Code cap $ <input name="claude" type="number" min="0" step="1" value="${num(b.sourceBudgets.claude)}"></label>
      <label>Copilot cap $ <input name="copilot" type="number" min="0" step="1" value="${num(b.sourceBudgets.copilot)}"></label>
      <label>Codex cap $ <input name="codex" type="number" min="0" step="1" value="${num(b.sourceBudgets.codex)}"></label>
      <label>Cursor cap $ <input name="cursor" type="number" min="0" step="1" value="${num(b.sourceBudgets.cursor)}"></label>
      <button type="submit">Save budget</button>
    </fieldset>
  </form>`;
}
