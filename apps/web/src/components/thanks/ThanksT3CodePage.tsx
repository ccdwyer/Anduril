import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import {
  ArrowLeftIcon,
  BotIcon,
  Code2Icon,
  CpuIcon,
  ExternalLinkIcon,
  GitBranchIcon,
  GlobeIcon,
  HeartIcon,
  LaptopIcon,
  ScaleIcon,
} from "lucide-react";

import { AndurilWordmark } from "../AndurilWordmark";
import { T3Wordmark } from "../T3Wordmark";
import { useNavigateToMainApp } from "../sidebar/mainAppLocation";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { SidebarInset } from "../ui/sidebar";

const T3_CODE_REPO_URL = "https://github.com/pingdotgg/t3code";
const T3_HOME_URL = "https://t3.gg";
const THEO_PROFILE_URL = "https://x.com/theo";

export function ThanksT3CodePage() {
  const gt = useGT();
  const navigateToMainApp = useNavigateToMainApp();

  const foundations = [
    {
      icon: CpuIcon,
      title: gt`Local-first Effect & SQLite core`,
      description: gt`Durable event-sourced state, SQLite projections, and typed WebSocket and RPC plumbing that power every session.`,
    },
    {
      icon: BotIcon,
      title: gt`Multi-provider agent harness`,
      description: gt`Unified orchestration across Claude Code, Codex, Gemini, and extensible ACP and MCP providers.`,
    },
    {
      icon: LaptopIcon,
      title: gt`Desktop, web & mobile shell`,
      description: gt`Thoughtful Electron, React, Tailwind, and mobile architecture with custom theming and keyboard-first ergonomics.`,
    },
    {
      icon: GitBranchIcon,
      title: gt`Git worktrees & review flow`,
      description: gt`Isolated worktrees, fast stacked diffs, pull requests, and issue tracking woven right into the coding loop.`,
    },
    {
      icon: GlobeIcon,
      title: gt`Remote pairing & live previews`,
      description: gt`Secure pairing flows, embedded browser preview automation, and seamless cross-device environment links.`,
    },
    {
      icon: Code2Icon,
      title: gt`Open-source craftsmanship`,
      description: gt`Building t3code in the open with rare taste, speed, and care, giving projects like Anduril an extraordinary head start.`,
    },
  ] as const;

  return (
    <SidebarInset className="h-dvh overflow-y-auto scrollbar-gutter-both">
      <div className="mx-auto flex w-full max-w-4xl flex-col gap-8 px-6 py-10 sm:px-10 sm:py-14">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <Button size="sm" variant="ghost" onClick={() => void navigateToMainApp()}>
            <ArrowLeftIcon className="size-3.5" />
            <T>Back to workspace</T>
          </Button>
          <Badge variant="outline">
            <HeartIcon className="size-3 fill-destructive text-destructive" />
            <T>Built with &amp; based on T3 Code</T>
          </Badge>
        </div>

        <section
          aria-labelledby="thanks-t3code-heading"
          className="relative overflow-hidden rounded-2xl border border-border bg-card p-7 shadow-xs sm:p-10"
        >
          <div
            aria-hidden
            className="pointer-events-none absolute -top-24 -right-24 size-72 rounded-full bg-accent/25 blur-3xl"
          />
          <div className="relative flex flex-col gap-6">
            <div className="flex flex-wrap items-center gap-3">
              <span className="inline-flex items-center gap-1.5 rounded-full border border-border bg-background px-3 py-1.5 text-sm font-semibold tracking-tight">
                <AndurilWordmark aria-hidden className="size-3.5 shrink-0" />
                <span>Anduril</span>
              </span>
              <span className="text-xs font-medium text-muted-foreground">
                <T>built on</T>
              </span>
              <span className="inline-flex items-baseline gap-1.5 rounded-full border border-border bg-background px-3.5 py-1.5 text-sm font-medium tracking-tight">
                <T3Wordmark aria-label="T3" className="h-3 w-auto shrink-0 text-foreground" />
                {/* oxlint-disable-next-line t3code/no-untranslated-copy -- upstream product wordmark */}
                <span className="text-muted-foreground">Code</span>
              </span>
            </div>

            <div className="space-y-3">
              <h1
                id="thanks-t3code-heading"
                className="text-2xl font-semibold tracking-tight text-foreground sm:text-3xl"
              >
                <T>Thank you, Theo &amp; the T3 Code team</T>
              </h1>
              <p className="max-w-2xl text-sm leading-relaxed text-muted-foreground sm:text-base">
                <T>
                  Anduril was built with and directly based on t3code, created by Theo Browne and
                  the Ping / T3 Code team. Everything in this workspace stands on the architecture,
                  engineering discipline, and open-source generosity they poured into T3 Code.
                </T>
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2.5 pt-1">
              <Button
                render={<a href={T3_CODE_REPO_URL} target="_blank" rel="noreferrer noopener" />}
                size="sm"
              >
                <T>T3 Code on GitHub</T>
                <ExternalLinkIcon className="size-3.5" />
              </Button>
              <Button
                render={<a href={T3_HOME_URL} target="_blank" rel="noreferrer noopener" />}
                size="sm"
                variant="outline"
              >
                <span>t3.gg</span>
                <ExternalLinkIcon className="size-3.5" />
              </Button>
              <Button
                render={<a href={THEO_PROFILE_URL} target="_blank" rel="noreferrer noopener" />}
                size="sm"
                variant="outline"
              >
                <T>Theo (@theo)</T>
                <ExternalLinkIcon className="size-3.5" />
              </Button>
            </div>
          </div>
        </section>

        <section aria-labelledby="thanks-foundations-heading" className="space-y-4">
          <div className="space-y-1">
            <h2
              id="thanks-foundations-heading"
              className="text-base font-semibold tracking-tight text-foreground"
            >
              <T>Built on the foundation of t3code</T>
            </h2>
            <p className="text-sm text-muted-foreground">
              <T>
                A look at the core pieces from Theo and his team that made Anduril possible from day
                one.
              </T>
            </p>
          </div>

          <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
            {foundations.map((item) => {
              const Icon = item.icon;
              return (
                <div
                  key={item.title}
                  className="flex flex-col gap-2 rounded-xl border border-border bg-card p-5"
                >
                  <div className="flex items-center gap-2.5">
                    <span className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-background text-foreground">
                      <Icon className="size-4" />
                    </span>
                    <h3 className="text-sm font-semibold text-foreground">{item.title}</h3>
                  </div>
                  <p className="text-xs leading-relaxed text-muted-foreground">
                    {item.description}
                  </p>
                </div>
              );
            })}
          </div>
        </section>

        <section className="rounded-2xl border border-border bg-card/60 p-6 sm:p-7">
          <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="space-y-1.5">
              <h2 className="text-sm font-semibold text-foreground">
                <T>With deep appreciation</T>
              </h2>
              <p className="max-w-xl text-xs leading-relaxed text-muted-foreground sm:text-sm">
                <T>
                  Huge thanks to Theo, the entire T3 Code / Ping Labs engineering team, and every
                  contributor who helped build t3code. Standing on shoulders this strong is what
                  makes open-source software magic.
                </T>
              </p>
            </div>
            <Button
              render={<Link to="/settings/open-source-licenses" />}
              size="sm"
              variant="outline"
              className="shrink-0 self-start sm:self-center"
            >
              <ScaleIcon className="size-3.5" />
              <T>Open-source licenses</T>
            </Button>
          </div>
        </section>
      </div>
    </SidebarInset>
  );
}
