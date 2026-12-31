import type DatabaseType from 'better-sqlite3';
import { readSettings, type AlertSettings } from '../../lib/settings.js';
import { getConfig, type SourceBudgets } from '../../lib/config.js';
import { bucketProject } from '../lib/project-bucket.js';
import { matchesHiddenPattern, normalizeProjectToken } from '../lib/hidden-projects.js';
import { TOOL_KEYS, type ToolKey } from '../lib/tools.js';
import { firstCursorSlot } from './cursor-spend.js';
import { presentScopes } from './scoped-rollup.js';

export type SettingsViewModel = {
  llm: {
    backend: string;
    openrouter: { hasKey: boolean; keyTail: string | null; model: string };
    ollama: { baseUrl: string; model: string };
  };
  // Raw patterns from settings.json, in file order.
  hiddenProjects: string[];
  // Every project in the ledger with its current visibility, so the page
  // can offer a picker instead of asking the user to type a pattern.
  projects: Array<{ key: string; name: string; hidden: boolean }>;
  // Which Claude limit alerts the menu-bar app notifies about.
  alerts: AlertSettings;
  // Budget values come from the Tokentrail config file (not settings.json).
  budget: {
    monthlyBudgetUsd: number | null;
    budgetCycleStartDay: number;
    sourceBudgets: SourceBudgets;
    // The tools to offer a cap for: those this ledger has ever recorded, and
    // any that has a cap already, so it can be changed or cleared.
    tools: ToolKey[];
  };
};

function capTools(db: DatabaseType.Database | undefined, caps: SourceBudgets): ToolKey[] {
  const used = new Set<string>(db ? presentScopes(db) : []);
  // Cursor's daily rows go with each cycle; its quarter hours stay.
  if (db && firstCursorSlot(db)) used.add('cursor');
  const tools = TOOL_KEYS.filter((k) => used.has(k) || caps[k] != null);
  return tools.length > 0 ? tools : ['claude'];
}

export function buildSettingsVM(db?: DatabaseType.Database): SettingsViewModel {
  const s = readSettings();
  const cfg = getConfig();
  const key = s.llm.openrouter.apiKey ?? null;
  const patterns = s.hiddenProjects.map(normalizeProjectToken).filter((p) => p.length > 0);

  const projects: SettingsViewModel['projects'] = [];
  if (db) {
    const rows = db
      .prepare(`
        SELECT feature_key AS featureKey,
               MAX(feature_name) AS featureName,
               MAX(repo) AS repo
        FROM feature_rollups
        GROUP BY feature_key
      `)
      .all() as Array<{ featureKey: string; featureName: string; repo: string | null }>;
    const seen = new Map<string, { key: string; name: string; hidden: boolean }>();
    for (const r of rows) {
      const { projectKey, projectName } = bucketProject(r);
      if (seen.has(projectKey)) continue;
      seen.set(projectKey, {
        key: projectKey,
        name: projectName,
        hidden: matchesHiddenPattern(patterns, projectKey, projectName, r.repo, r.featureKey, r.featureName),
      });
    }
    projects.push(...[...seen.values()].sort((a, b) => a.name.localeCompare(b.name)));
  }

  return {
    llm: {
      backend: s.llm.backend,
      openrouter: {
        hasKey: !!key,
        keyTail: key ? key.slice(-4) : null,
        model: s.llm.openrouter.model,
      },
      ollama: { baseUrl: s.llm.ollama.baseUrl, model: s.llm.ollama.model },
    },
    hiddenProjects: s.hiddenProjects,
    projects,
    alerts: s.alerts,
    budget: {
      monthlyBudgetUsd: cfg.monthlyBudgetUsd,
      budgetCycleStartDay: cfg.budgetCycleStartDay,
      sourceBudgets: cfg.sourceBudgets,
      tools: capTools(db, cfg.sourceBudgets),
    },
  };
}
