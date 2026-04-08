#!/usr/bin/env bun

/**
 * Cost tracking statusline for Claude Code
 *
 * Displays: 📁 dir | 🌿 branch | model - $cost 45k/200k (23%)
 *
 * Uses native cost tracking from Claude Code's statusline input.
 * Falls back to OpenRouter API if OPENROUTER_API_KEY is set.
 *
 * Setup: Add to your ~/.claude/settings.json:
 * {
 *   "statusLine": {
 *     "type": "command",
 *     "command": "bun /path/to/statusline.ts"
 *   }
 * }
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { execSync } from 'node:child_process';

interface StatuslineInput {
  session_id: string;
  transcript_path: string;
  cwd: string;
  workspace: {
    current_dir: string;
  };
  model: {
    id: string;
    display_name: string;
  };
  cost: {
    total_cost_usd: number;
    total_duration_ms: number;
  };
  context_window: {
    context_window_size: number;
    used_percentage: number | null;
    current_usage: {
      input_tokens: number;
      cache_creation_input_tokens: number;
      cache_read_input_tokens: number;
    } | null;
  };
}

interface GenerationData {
  total_cost: number;
  model: string;
}

interface State {
  seen_ids: string[];
  total_cost: number;
  last_model: string;
}

async function fetchGeneration(id: string, apiKey: string): Promise<GenerationData | null> {
  try {
    const res = await fetch(`https://openrouter.ai/api/v1/generation?id=${id}`, {
      headers: {
        Authorization: `Bearer ${apiKey}`,
      },
    });

    if (!res.ok) {
      return null;
    }

    const json = await res.json();
    const data = json?.data;

    if (!data || typeof data.total_cost !== 'number') {
      return null;
    }

    return data;
  } catch {
    return null;
  }
}

function extractGenerationIds(transcriptPath: string): string[] {
  try {
    const content = readFileSync(transcriptPath, 'utf-8');
    const ids: string[] = [];

    for (const line of content.split('\n')) {
      if (!line.trim()) {
        continue;
      }
      try {
        const entry = JSON.parse(line);
        const messageId = entry?.message?.id;
        if (typeof messageId === 'string' && messageId.startsWith('gen-')) {
          ids.push(messageId);
        }
      } catch {
        // Skip malformed lines
      }
    }

    return [...new Set(ids)];
  } catch {
    return [];
  }
}

function loadState(statePath: string): State {
  const defaultState: State = {
    seen_ids: [],
    total_cost: 0,
    last_model: '',
  };

  if (!existsSync(statePath)) {
    return defaultState;
  }

  try {
    const content = readFileSync(statePath, 'utf-8');
    if (!content.trim()) {
      return defaultState;
    }

    const parsed = JSON.parse(content);

    if (!Array.isArray(parsed.seen_ids)) {
      return defaultState;
    }

    return {
      seen_ids: parsed.seen_ids,
      total_cost: typeof parsed.total_cost === 'number' ? parsed.total_cost : 0,
      last_model: typeof parsed.last_model === 'string' ? parsed.last_model : '',
    };
  } catch {
    return defaultState;
  }
}

function saveState(statePath: string, state: State): void {
  writeFileSync(statePath, JSON.stringify(state, null, 2));
}

function shortModelName(model: string): string {
  return model.replace(/^[^/]+\//, '').replace(/-\d{8}$/, '');
}

async function main(): Promise<void> {
  const openRouterKey = process.env.OPENROUTER_API_KEY ?? '';

  let inputData = '';
  for await (const chunk of process.stdin) {
    inputData += chunk;
  }

  const input: StatuslineInput = JSON.parse(inputData);
  const cwd = input?.cwd ?? input?.workspace?.current_dir ?? process.cwd();
  const ctxWindow = input?.context_window;
  const nativeCost = input?.cost?.total_cost_usd;
  const model = input?.model?.display_name || input?.model?.id || '';

  // Get directory name and git branch
  const dirName = cwd.split('/').pop() ?? cwd;
  let gitBranch = '';
  try {
    gitBranch = execSync('git branch --show-current', { cwd, encoding: 'utf-8' }).trim();
  } catch {
    // Not a git repo
  }

  let totalCost = nativeCost ?? 0;

  // Use OpenRouter mode if we have an OpenRouter key (for more accurate per-turn costs)
  if (openRouterKey && input?.session_id && input?.transcript_path) {
    const statePath = `/tmp/claude-cost-${input.session_id}.json`;
    const state = loadState(statePath);

    const allIds = extractGenerationIds(input.transcript_path);
    const seenSet = new Set(state.seen_ids);
    const newIds = allIds.filter((id) => !seenSet.has(id));

    for (const id of newIds) {
      const gen = await fetchGeneration(id, openRouterKey);

      if (!gen) {
        continue;
      }
      state.total_cost += gen.total_cost ?? 0;

      if (gen.model) {
        state.last_model = gen.model;
      }

      state.seen_ids.push(id);
    }

    saveState(statePath, state);
    totalCost = state.total_cost;
  }

  const location = gitBranch ? `📁 ${dirName} | 🌿 ${gitBranch}` : `📁 ${dirName}`;
  const shortModel = shortModelName(model);

  let ctxStr = '';
  if (ctxWindow && ctxWindow.used_percentage != null) {
    const max = ctxWindow.context_window_size;
    const pct = ctxWindow.used_percentage;
    const used = Math.round((pct / 100) * max);
    const usedK = (used / 1000).toFixed(1);
    const maxK = (max / 1000).toFixed(0);
    ctxStr = ` ${usedK}k/${maxK}k (${pct.toFixed(0)}%)`;
  }

  process.stdout.write(`${location} | ${shortModel} - $${totalCost.toFixed(4)}${ctxStr}`);
}

main().catch((err) => {
  process.stdout.write(`error: ${err.message}`);
});
