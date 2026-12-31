// Settings page: hidden projects, the LLM backend, budget and limit alerts.
// Every write posts to /api/settings or /api/budget and draws the page again.
// It starts on each Settings page the router swaps in (page.ts), and does
// nothing on any other page.
import { onPage, reloadPage } from './page.js';

type SettingsPayload = {
  hiddenProjects?: string[];
  llm: {
    backend: string;
    openrouter: { model: string; hasKey?: boolean };
    ollama: { baseUrl: string; model: string };
  };
};

const byId = <T extends HTMLElement>(id: string) => document.getElementById(id) as T | null;
const getSettings = async (): Promise<SettingsPayload> => (await fetch('/api/settings')).json();

// A 403 carries the server's explanation (edits need this user's session).
async function failText(r: Response): Promise<string | number> {
  const o: { error?: string } = await r.json().catch(() => ({}));
  return o.error || r.status;
}

// --- Hidden projects: add/remove applies immediately (no Save needed) ---
async function postHiddenProjects(next: string[]): Promise<void> {
  const r = await fetch('/api/settings', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ hiddenProjects: next }),
  });
  if (r.ok) reloadPage();
  else alert('Update failed: ' + await failText(r));
}

function main(): void {
  const form = byId<HTMLFormElement>('llm-form');
  if (!form) return;

  const hideSelect = byId<HTMLSelectElement>('hide-project-select');
  const hideBtn = byId<HTMLButtonElement>('hide-project-btn');
  if (hideSelect && hideBtn) {
    hideSelect.addEventListener('change', () => { hideBtn.disabled = !hideSelect.value; });
    hideBtn.addEventListener('click', async () => {
      if (!hideSelect.value) return;
      const cur = await getSettings();
      const next = (cur.hiddenProjects || []).slice();
      if (!next.includes(hideSelect.value)) next.push(hideSelect.value);
      await postHiddenProjects(next);
    });
  }

  document.querySelectorAll('.hidden-chip-remove').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const pattern = btn.closest('.hidden-chip')?.getAttribute('data-pattern');
      const cur = await getSettings();
      await postHiddenProjects((cur.hiddenProjects || []).filter((p) => p !== pattern));
    });
  });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(form);
    const body: { llm: { backend: FormDataEntryValue | null; openrouter: { apiKey: FormDataEntryValue | null; model: FormDataEntryValue }; ollama: { baseUrl: FormDataEntryValue; model: FormDataEntryValue } } } = {
      llm: {
        backend: fd.get('backend'),
        openrouter: {
          apiKey: fd.get('openrouter.apiKey') || null,
          model: fd.get('openrouter.model') || 'anthropic/claude-haiku-4.5',
        },
        ollama: {
          baseUrl: fd.get('ollama.baseUrl') || 'http://localhost:11434/v1',
          model: fd.get('ollama.model') || 'qwen2.5:3b',
        },
      },
    };
    // Preserve existing key if user left the field blank.
    if (!body.llm.openrouter.apiKey) {
      const cur = await getSettings();
      if (cur.llm.openrouter.hasKey) body.llm.openrouter.apiKey = '__KEEP__';
    }
    const r = await fetch('/api/settings', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (r.ok) reloadPage();
    else alert('Save failed: ' + await failText(r));
  });

  // Populate the Ollama model dropdown from the local install. Falls back to a
  // free-text input when Ollama is unreachable or has no models pulled.
  async function refreshOllamaModels(): Promise<void> {
    const field = form!.querySelector<HTMLInputElement | HTMLSelectElement>('[name="ollama.model"]');
    if (!field) return;
    const baseUrl = form!.querySelector<HTMLInputElement>('input[name="ollama.baseUrl"]')!.value;
    let data: { ok: boolean; models?: string[] };
    try {
      const r = await fetch('/api/ollama/models?baseUrl=' + encodeURIComponent(baseUrl));
      data = await r.json();
    } catch { data = { ok: false }; }
    if (!field.isConnected) return;   // the page has gone meanwhile

    const current = field.value;

    const models = data.ok && Array.isArray(data.models) ? data.models : [];
    if (models.length === 0) {
      if (field.tagName === 'SELECT') {
        const input = document.createElement('input');
        input.type = 'text';
        input.name = 'ollama.model';
        input.value = current;
        field.replaceWith(input);
      }
      return;
    }

    let select = field as HTMLSelectElement;
    if (field.tagName !== 'SELECT') {
      select = document.createElement('select');
      select.name = 'ollama.model';
      select.id = 'ollama-model-select';
      field.replaceWith(select);
    }
    select.innerHTML = '';
    if (current && !models.includes(current)) {
      const opt = document.createElement('option');
      opt.value = current;
      opt.textContent = current + ' (not installed)';
      opt.selected = true;
      select.appendChild(opt);
    }
    for (const m of models) {
      const opt = document.createElement('option');
      opt.value = m;
      opt.textContent = m;
      if (m === current) opt.selected = true;
      select.appendChild(opt);
    }
  }

  refreshOllamaModels();
  form.querySelector<HTMLInputElement>('input[name="ollama.baseUrl"]')!.addEventListener('change', refreshOllamaModels);

  document.querySelectorAll('button[data-test]').forEach((b) => {
    b.addEventListener('click', async () => {
      const backend = b.getAttribute('data-test');
      const model = backend === 'ollama'
        ? form.querySelector<HTMLInputElement | HTMLSelectElement>('[name="ollama.model"]')!.value
        : form.querySelector<HTMLInputElement>('input[name="openrouter.model"]')!.value;
      const r = await fetch('/api/settings/test', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ backend, model }),
      });
      const out: { ok: boolean; latencyMs?: number; error?: string } = await r.json();
      alert(out.ok ? `OK in ${out.latencyMs}ms` : `Error: ${out.error}`);
    });
  });

  // Typed-confirm flow for removing the stored OpenRouter API key.
  const removeBtn = byId<HTMLButtonElement>('remove-key-btn');
  const confirmDiv = byId<HTMLElement>('remove-key-confirm');
  const confirmInput = byId<HTMLInputElement>('remove-key-input');
  const confirmSubmit = byId<HTMLButtonElement>('remove-key-submit');
  const confirmCancel = byId<HTMLButtonElement>('remove-key-cancel');

  if (removeBtn && confirmDiv && confirmInput && confirmSubmit && confirmCancel) {
    const keyTail = confirmDiv.getAttribute('data-key-tail') || '';

    removeBtn.addEventListener('click', () => {
      confirmDiv.removeAttribute('hidden');
      removeBtn.closest('.remove-key-row')?.setAttribute('hidden', '');
      confirmInput.focus();
    });

    confirmInput.addEventListener('input', () => {
      confirmSubmit.disabled = confirmInput.value !== keyTail;
    });

    confirmSubmit.addEventListener('click', async () => {
      // Read current settings then POST with apiKey: null.
      const cur = await getSettings();
      const body = {
        llm: {
          backend: cur.llm.backend,
          openrouter: {
            apiKey: null,
            model: cur.llm.openrouter.model,
          },
          ollama: {
            baseUrl: cur.llm.ollama.baseUrl,
            model: cur.llm.ollama.model,
          },
        },
      };
      const r = await fetch('/api/settings', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (r.ok) reloadPage();
      else alert('Remove failed: ' + await failText(r));
    });

    confirmCancel.addEventListener('click', () => {
      confirmDiv.setAttribute('hidden', '');
      confirmInput.value = '';
      confirmSubmit.disabled = true;
      removeBtn.closest('.remove-key-row')?.removeAttribute('hidden');
    });
  }

  // Budget form: blank field = null (no cap). Numbers post to /api/budget.
  const budgetForm = byId<HTMLFormElement>('budget-form');
  if (budgetForm) {
    budgetForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(budgetForm);
      const numOrNull = (v: FormDataEntryValue | null): number | null => { const s = String(v ?? '').trim(); return s === '' ? null : Number(s); };
      const body = {
        monthlyBudgetUsd: numOrNull(fd.get('monthlyBudgetUsd')),
        budgetCycleStartDay: Number(fd.get('budgetCycleStartDay') || 1),
        // Only the caps on the form: a tool never used here has no field, and
        // saving mustn't touch it.
        sourceBudgets: Object.fromEntries(
          ['claude', 'copilot', 'codex', 'cursor'].filter((k) => fd.has(k)).map((k) => [k, numOrNull(fd.get(k))]),
        ),
      };
      const r = await fetch('/api/budget', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      if (r.ok) reloadPage();
      else alert('Save failed: ' + await failText(r));
    });
  }

  // Alerts: one checkbox per switch, posted as settings.json `alerts`.
  const alertsForm = byId<HTMLFormElement>('alerts-form');
  if (alertsForm) {
    alertsForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const on = (name: string) => alertsForm.querySelector<HTMLInputElement>(`input[name="${name}"]`)!.checked;
      const r = await fetch('/api/settings', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ alerts: { runOut: on('runOut'), useItOrLoseIt: on('useItOrLoseIt'), reset: on('reset'), findings: on('findings') } }),
      });
      if (r.ok) reloadPage();
      else alert('Save failed: ' + await failText(r));
    });
  }
}

onPage(main);
