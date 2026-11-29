"use client";

import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { getLiveReviewCount, setLiveReviewCount, subscribeLiveReviewCount } from "@/lib/review-count";
import { parseQueue, undecidedCount } from "@/lib/review-queue";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { BookOpen, Bookmark, CheckCheck, Compass, Moon, Plus, RotateCcw, Sun, X } from "lucide-react";
import { submissions } from "@/lib/fixtures";
import { decisionFor, isReady } from "@/lib/workspace";
import { AddDialog } from "./add-dialog";
import { Modal } from "./modal";
import { useWorkspace } from "./workspace-provider";

export function Shell({ children, liveEnabled }: { children: ReactNode; liveEnabled: boolean }) {
  const path = usePathname();
  const { state, hydrated, notice, notify, reset } = useWorkspace();
  const [addOpen, setAddOpen] = useState(false);
  const [resetOpen, setResetOpen] = useState(false);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => notify(""), 6000);
    return () => clearTimeout(timer);
  }, [notice, notify]);
  useEffect(() => {
    // Live mode: the badge shows on every page, from the owner-gated ids-only queue read.
    if (!liveEnabled || getLiveReviewCount() !== null) return;
    let alive = true;
    fetch("/api/review?ids=1", { cache: "no-store" })
      .then((response) => (response.ok ? (response.json() as Promise<{ ids: string[] }>) : null))
      .then((data) => {
        if (!alive || !data || getLiveReviewCount() !== null) return;
        let raw: string | null = null;
        try {
          raw = localStorage.getItem("blackbook.shadow-review.v2");
        } catch {
          /* No storage: nothing is decided locally. */
        }
        setLiveReviewCount(undecidedCount(data.ids, parseQueue(raw).decisions));
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [liveEnabled]);
  const liveCount = useSyncExternalStore(subscribeLiveReviewCount, getLiveReviewCount, () => null);
  // Live mode never shows demo-fixture counts: the badge waits for the live queue to report.
  const readyCount = liveEnabled
    ? liveCount
    : submissions.filter((submission) => isReady(submission) && !decisionFor(state, submission)).length;
  const view =
    path === "/review"
      ? "Review"
      : path === "/shortlist"
        ? "Shortlist"
        : "Explore";
  const liveExplore = liveEnabled && view === "Explore";
  function toggleTheme() {
    const root = document.documentElement;
    const theme = root.dataset.theme === "dark" ? "light" : "dark";
    root.dataset.theme = theme;
    try {
      localStorage.setItem("blackbook-theme", theme);
    } catch {
      /* Theme still works without storage. */
    }
  }
  return (
    <div className="workspace-shell">
      <aside className="rail">
        <Link href="/explore" className="rail-logo" aria-label="Blackbook home" data-tip="Blackbook">
          <BookOpen size={18} />
        </Link>
        <nav aria-label="Main navigation" className="rail-nav">
          <Link
            href="/explore"
            className={view === "Explore" ? "rail-item active" : "rail-item"}
            aria-current={view === "Explore" ? "page" : undefined}
            aria-label="Explore"
            data-tip="Explore"
          >
            <Compass size={17} />
          </Link>
          <Link
            href="/shortlist"
            className={view === "Shortlist" ? "rail-item active" : "rail-item"}
            aria-current={view === "Shortlist" ? "page" : undefined}
            aria-label={!liveEnabled && state.shortlist.length > 0 ? `Shortlist, ${state.shortlist.length} saved` : "Shortlist"}
            data-tip="Shortlist"
          >
            <Bookmark size={17} />
          </Link>
          <Link
            href="/review"
            className={view === "Review" ? "rail-item active" : "rail-item"}
            aria-current={view === "Review" ? "page" : undefined}
            aria-label={hydrated && readyCount !== null ? `Review, ${readyCount} waiting` : "Review"}
            data-tip="Review"
          >
            <CheckCheck size={17} />
            {hydrated && readyCount !== null && readyCount > 0 && <span className="rail-badge">{readyCount}</span>}
          </Link>
          <button className="rail-item" aria-label="Add for review" data-tip="Add for review" onClick={() => setAddOpen(true)}>
            <Plus size={17} />
          </button>
        </nav>
        <div className="rail-bottom">
          {!liveEnabled && (
            <button className="rail-item" aria-label="Reset demo" data-tip="Reset demo" onClick={() => setResetOpen(true)}>
              <RotateCcw size={16} />
            </button>
          )}
          <button className="rail-item theme-toggle" onClick={toggleTheme} aria-label="Toggle color theme" data-tip="Theme">
            <Moon className="moon-icon" size={16} />
            <Sun className="sun-icon" size={16} />
          </button>
        </div>
      </aside>
      <div className="main-column">
        {notice && !liveExplore && (
          <div className="preview-strip">
            <div className="workspace-notice" role="status">
              <CheckCheck size={17} />
              <span>{notice}</span>
              <button
                className="icon-button"
                aria-label="Dismiss notification"
                onClick={() => notify("")}
              >
                <X size={14} />
              </button>
            </div>
          </div>
        )}
        <main id="main-content">{children}</main>
      </div>
      <AddDialog open={addOpen} onOpenChange={setAddOpen} />
      <Modal
        open={resetOpen}
        onOpenChange={setResetOpen}
        title="Reset demo?"
        description="Clears demo data saved in this browser."
      >
        <div className="about-content">
          <div className="form-actions">
            <button
              className="button secondary"
              onClick={() => setResetOpen(false)}
            >
              Keep exploring
            </button>
            <button
              className="button danger"
              onClick={() => {
                reset();
                setResetOpen(false);
              }}
            >
              Reset demo
            </button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
