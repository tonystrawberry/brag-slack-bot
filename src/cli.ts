#!/usr/bin/env node
import { program } from "commander";
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { createSlackClient, resolveCurrentUser, fetchConversationSnippets } from "./slack.js";
import { generateBragSummary, combineMonthlySummaries, buildSourcesSection } from "./summarize.js";
import type { ConversationSnippet } from "./types.js";

/**
 * Parses a --last period (e.g. "30d", "2w") into since/until dates relative to now.
 * @param value - Period string: N followed by "d" (days) or "w" (weeks), e.g. "7d", "2w".
 * @returns Object with since and until Date values.
 * @throws Error if value is invalid (not a positive number or missing d/w suffix).
 */
function parseLast(value: string): { since: Date; until: Date } {
  const now = new Date();
  const n = parseInt(value, 10);
  if (Number.isNaN(n) || n < 1) {
    throw new Error(`Invalid --last value: ${value}. Use e.g. 7d or 30d.`);
  }
  const until = new Date(now);
  const since = new Date(now);
  if (value.endsWith("d")) {
    since.setDate(since.getDate() - n);
  } else if (value.endsWith("w")) {
    since.setDate(since.getDate() - n * 7);
  } else {
    since.setDate(since.getDate() - n);
  }
  return { since, until };
}

/**
 * Parses --since and --until date strings into Date objects.
 * @param sinceStr - Start date (YYYY-MM-DD or parseable by Date).
 * @param untilStr - End date (YYYY-MM-DD or parseable by Date).
 * @returns Object with since and until Date values.
 * @throws Error if dates are invalid or since >= until.
 */
function parseDates(sinceStr: string, untilStr: string): { since: Date; until: Date } {
  const since = new Date(sinceStr);
  const until = new Date(untilStr);
  if (Number.isNaN(since.getTime())) throw new Error(`Invalid --since date: ${sinceStr}`);
  if (Number.isNaN(until.getTime())) throw new Error(`Invalid --until date: ${untilStr}`);
  if (since >= until) throw new Error("--since must be before --until");
  return { since, until };
}

/**
 * Splits a date range into full calendar months (1st 00:00:00 – last day 23:59:59). Same month always has the same start/end for stable cache keys.
 * @param since - Start of the requested range.
 * @param until - End of the requested range.
 * @returns Array of { start, end, label } for each month that overlaps [since, until].
 */
function getMonthBoundaries(
  since: Date,
  until: Date
): Array<{ start: Date; end: Date; label: string }> {
  const months: Array<{ start: Date; end: Date; label: string }> = [];
  const sinceDay = new Date(since);
  sinceDay.setHours(0, 0, 0, 0);
  const untilEnd = new Date(until);
  untilEnd.setHours(23, 59, 59, 999);

  let y = sinceDay.getFullYear();
  let m = sinceDay.getMonth();
  while (true) {
    const monthStart = new Date(y, m, 1, 0, 0, 0, 0);
    const monthEnd = new Date(y, m + 1, 0, 23, 59, 59, 999);
    if (monthStart > untilEnd) break;
    if (monthEnd >= sinceDay) {
      months.push({
        start: monthStart,
        end: monthEnd,
        label: monthStart.toLocaleString("en-US", { month: "long", year: "numeric" }),
      });
    }
    m++;
    if (m > 11) {
      m = 0;
      y++;
    }
  }
  return months;
}

/**
 * Loads .env from the current working directory into process.env. Does not override existing env vars. No-op if file is missing or unreadable.
 */
function loadEnv(): void {
  try {
    const path = resolve(process.cwd(), ".env");
    const content = readFileSync(path, "utf-8");
    for (const line of content.split("\n")) {
      const trimmed = line.trim();
      if (trimmed.startsWith("#") || !trimmed) continue;
      const eq = trimmed.indexOf("=");
      if (eq > 0) {
        const key = trimmed.slice(0, eq).trim();
        const value = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
        if (!process.env[key]) process.env[key] = value;
      }
    }
  } catch {
    // .env optional
  }
}

program
  .name("brag")
  .description("Generate a brag summary from your Slack participation for performance evaluations")
  .option("--since <date>", "Start date (YYYY-MM-DD)")
  .option("--until <date>", "End date (YYYY-MM-DD)")
  .option("--last <period>", "Last N days or weeks (e.g. 30d, 2w)")
  .option("-o, --output <path>", "Output file path (default: brag-summary-<date>.md)")
  .option("--stdout", "Print summary to stdout instead of writing a file")
  .option("--format <format>", "Output format: markdown | html", "markdown")
  .option("--no-cache", "Ignore cache and fetch from Slack")
  .option("--lang <code>", "Output language: en | ja", "en")
  .option("--sources", "Append 'Conversations analyzed' section with channel list and Slack links")
  .action(async (opts) => {
    loadEnv();

    let since: Date;
    let until: Date;
    if (opts.last) {
      const parsed = parseLast(opts.last);
      since = parsed.since;
      until = parsed.until;
    } else if (opts.since && opts.until) {
      const parsed = parseDates(opts.since, opts.until);
      since = parsed.since;
      until = parsed.until;
    } else {
      console.error("Provide either --since and --until, or --last (e.g. --last 30d).");
      process.exit(1);
    }

    const client = createSlackClient();
    console.error("Resolving current user...");
    const { user_id: userId, workspace_url: workspaceUrl } = await resolveCurrentUser(client);
    const maxSnippetsEnv = process.env.BRAG_MAX_SNIPPETS;
    const maxSnippets = maxSnippetsEnv ? parseInt(maxSnippetsEnv, 10) : undefined;
    const slackOptions = {
      userId,
      since,
      until,
      workspaceUrl,
      ...(Number.isInteger(maxSnippets) && maxSnippets! > 0 ? { maxSnippets } : {}),
      skipCache: opts.cache === false,
    };

    const lang = (opts.lang ?? process.env.BRAG_LANG ?? "en").toLowerCase();

    const months = getMonthBoundaries(since, until);
    console.error(`Splitting period into ${months.length} month(s). Summarizing each month.`);

    const allSnippets: ConversationSnippet[] = [];
    const monthlySummaries: Array<{ label: string; summary: string }> = [];

    for (let i = 0; i < months.length; i++) {
      const { start: monthStart, end: monthEnd, label } = months[i]!;
      const monthRange = `${monthStart.toISOString().slice(0, 10)} to ${monthEnd.toISOString().slice(0, 10)}`;
      console.error(`\n--- Month ${i + 1}/${months.length}: ${label} (${monthRange}) ---`);
      const snippets = await fetchConversationSnippets(client, { ...slackOptions, since: monthStart, until: monthEnd });
      allSnippets.push(...snippets);
      if (snippets.length > 0) {
        console.error(`Summarizing ${label} (${snippets.length} snippet(s))...`);
        const monthSummary = await generateBragSummary(snippets, monthStart, monthEnd, {
          omitSources: true,
          language: lang,
          periodLabel: label,
        });
        monthlySummaries.push({ label, summary: monthSummary });
      } else {
        const noMessages =
          lang === "ja"
            ? "この月にSlackメッセージは見つかりませんでした。"
            : "No Slack messages found for this month.";
        monthlySummaries.push({ label, summary: noMessages });
      }
    }

    const channelNames = [...new Set(allSnippets.map((s) => s.channel_name))].sort();
    console.error(`\nAnalyzed channels (${channelNames.length}): ${channelNames.join(", ")}`);
    console.error(`Total snippet(s): ${allSnippets.length}. Combining ${monthlySummaries.length} monthly summaries...`);

    let markdown = combineMonthlySummaries(monthlySummaries, since, until, lang);
    if (opts.sources && allSnippets.length > 0) {
      markdown = `${markdown}\n\n---\n\n${buildSourcesSection(allSnippets, lang)}`;
    }

    if (opts.stdout) {
      process.stdout.write(markdown);
      return;
    }

    const defaultFileName = `brag-summary-${since.toISOString().slice(0, 10)}-to-${until.toISOString().slice(0, 10)}.md`;
    const outPath =
      opts.output ?? resolve(process.cwd(), "output", defaultFileName);
    const outDir = resolve(outPath, "..");
    if (!existsSync(outDir)) {
      mkdirSync(outDir, { recursive: true });
    }
    writeFileSync(outPath, markdown, "utf-8");
    console.error(`Wrote ${outPath}`);
  });

program.parse();
