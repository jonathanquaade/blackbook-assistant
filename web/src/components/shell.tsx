"use client";

import { useEffect, useState, type ReactNode } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { BookOpen, Bookmark, CheckCheck, Compass, Moon, Plus, Sun, X } from "lucide-react";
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
  const readyCount = submissions.filter(
    (submission) => isReady(submission) && !decisionFor(state, submission),
  ).length;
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
      <aside className="sidebar">
        <Link href="/explore" className="brand" aria-label="Blackbook home">
          <span className="brand-mark">
            <BookOpen size={19} />
          </span>
          blackbook<span className="brand-dot">.</span>
        </Link>
        <nav aria-label="Main navigation">
          <Link
            href="/explore"
            className={view === "Explore" ? "nav-item active" : "nav-item"}
            aria-current={view === "Explore" ? "page" : undefined}
          >
            <Compass size={17} />
            <span>Explore</span>
          </Link>
          <Link
            href="/shortlist"
            className={view === "Shortlist" ? "nav-item active" : "nav-item"}
            aria-current={view === "Shortlist" ? "page" : undefined}
          >
            <Bookmark size={17} />
            <span>Shortlist</span>
            {state.shortlist.length > 0 && (
              <span className="nav-count">{state.shortlist.length}</span>
            )}
          </Link>
          <Link
            href="/review"
            className={view === "Review" ? "nav-item active" : "nav-item"}
            aria-current={view === "Review" ? "page" : undefined}
          >
            <CheckCheck size={17} />
            <span>Review</span>
            <span className="nav-count">{hydrated ? readyCount : "…"}</span>
          </Link>
        </nav>
        <button
          className="sidebar-add"
          aria-label="Add for review"
          title="Add for review"
          onClick={() => setAddOpen(true)}
        >
          <Plus size={15} /> Add for review
        </button>
        <div className="sidebar-bottom">
          <button
            className="icon-button theme-toggle"
            onClick={toggleTheme}
            aria-label="Toggle color theme"
          >
            <Moon className="moon-icon" size={16} />
            <Sun className="sun-icon" size={16} />
          </button>
          {!liveEnabled && (
            <button
              className="sidebar-utility"
              onClick={() => setResetOpen(true)}
            >
              Reset demo
            </button>
          )}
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
