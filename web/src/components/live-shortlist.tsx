"use client";

import { useEffect, useMemo, useState, useCallback, useSyncExternalStore, type FormEvent } from "react";
import { ChevronDown, FolderPlus, Plus, Search, SlidersHorizontal, X } from "lucide-react";
import { addCollection, membersOf, parseCollections, removeCollection, toggleMember, type Collection } from "@/lib/collections";
import { LIVE_COLLECTIONS_KEY, toggleLiveShortlist, useLiveShortlist } from "@/lib/live-shortlist";
import type { LiveFilters, LiveResult } from "@/lib/live/search";
import { CAPABILITIES, PROFILE_TYPES, WORK_STATUSES } from "@/lib/types";
import { LiveCard } from "./live-card";
import { LiveProfileDialog } from "./live-profile-dialog";


/** Collections for live people: same shape as the demo ones, a separate key, so fixture ids can never mix in. */
const listeners = new Set<() => void>();
let memory: string | null = null;
const read = () => {
  try {
    return localStorage.getItem(LIVE_COLLECTIONS_KEY) ?? "[]";
  } catch {
    return "[]";
  }
};
function useLiveCollections() {
  const raw = useSyncExternalStore(
    (notify) => {
      listeners.add(notify);
      return () => void listeners.delete(notify);
    },
    () => memory ?? read(),
    () => "[]",
  );
  const collections = useMemo(() => parseCollections(raw), [raw]);
  const update = useCallback((change: (list: Collection[]) => Collection[]) => {
    const next = JSON.stringify(change(parseCollections(memory ?? read())));
    memory = next;
    try {
      localStorage.setItem(LIVE_COLLECTIONS_KEY, next);
    } catch {
      // Storage unavailable: collections live for this tab only.
    }
    listeners.forEach((notify) => notify());
  }, []);
  return { collections, update };
}

async function resolve(ids: string[], query: string, filters: LiveFilters, signal: AbortSignal): Promise<LiveResult[]> {
  if (ids.length === 0) return [];
  const response = await fetch("/api/search", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query, filters, ids }),
    signal,
  });
  if (!response.ok) throw new Error(String(response.status));
  return ((await response.json()) as { results: LiveResult[] }).results;
}

export function LiveShortlist() {
  const ids = useLiveShortlist();
  const { collections, update } = useLiveCollections();
  const [selection, setSelection] = useState("all");
  const [naming, setNaming] = useState(false);
  const [newName, setNewName] = useState("");
  const [input, setInput] = useState("");
  const [query, setQuery] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [filters, setFilters] = useState<LiveFilters>({});
  const [showFilters, setShowFilters] = useState(false);
  const [selected, setSelected] = useState<LiveResult | null>(null);
  const [base, setBase] = useState<LiveResult[] | null>(null);
  const [shown, setShown] = useState<LiveResult[] | null>(null);
  const [error, setError] = useState(false);
  const idKey = ids.join(",");
  const filterKey = JSON.stringify({ query, filters });
  const plain = !query && !filters.capability && !filters.workStatus && !filters.type;

  useEffect(() => {
    // Eligibility and the people come from the live index; an id that no longer qualifies just does not return.
    const controller = new AbortController();
    resolve(ids, "", {}, controller.signal)
      .then((results) => {
        setBase(results);
        setError(false);
      })
      .catch((reason: unknown) => {
        if ((reason as { name?: string }).name !== "AbortError") setError(true);
      });
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [idKey]);
  useEffect(() => {
    if (plain) return;
    const controller = new AbortController();
    resolve(ids, query, filters, controller.signal)
      .then(setShown)
      .catch((reason: unknown) => {
        if ((reason as { name?: string }).name !== "AbortError") setError(true);
      });
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [idKey, filterKey]);

  const resolvedIds = useMemo(() => (base ?? []).map((result) => result.id), [base]);
  const inSelection = useMemo(() => new Set(membersOf(collections, selection, resolvedIds)), [collections, selection, resolvedIds]);
  const source = plain ? base : shown;
  const results = (source ?? []).filter((result) => inSelection.has(result.id));
  const title = selection === "all" ? "Shortlist" : (collections.find((item) => item.id === selection)?.name ?? "Shortlist");
  const filterCount = [filters.capability, filters.workStatus, filters.type].filter(Boolean).length;
  const searchShown = searchOpen || input.length > 0;

  function submit(event: FormEvent) {
    event.preventDefault();
    setQuery(input.trim());
  }
  function stopSearch() {
    setInput("");
    setQuery("");
    setSearchOpen(false);
  }

  return (
    <div className="shortlist-layout">
      <aside className="collections" aria-label="Collections">
        <button className={selection === "all" ? "collection active" : "collection"} onClick={() => setSelection("all")}>
          All <span>{resolvedIds.length}</span>
        </button>
        {collections.map((collection) => (
          <button key={collection.id} className={selection === collection.id ? "collection active" : "collection"} onClick={() => setSelection(collection.id)}>
            <span className="collection-name">{collection.name}</span>
            <span>{membersOf(collections, collection.id, resolvedIds).length}</span>
          </button>
        ))}
        {naming ? (
          <form
            className="collection-new"
            onSubmit={(event) => {
              event.preventDefault();
              update((list) => addCollection(list, newName));
              setNaming(false);
              setNewName("");
            }}
          >
            <input autoFocus aria-label="Collection name" placeholder="Name" value={newName} maxLength={60} onChange={(event) => setNewName(event.target.value)} onBlur={() => !newName && setNaming(false)} />
          </form>
        ) : (
          <button className="collection quiet-add" onClick={() => setNaming(true)}>
            <Plus size={13} /> New collection
          </button>
        )}
        {selection !== "all" && (
          <button
            className="collection quiet-add"
            onClick={() => {
              update((list) => removeCollection(list, selection));
              setSelection("all");
            }}
          >
            Delete collection
          </button>
        )}
      </aside>
      <div className="explore-page page-enter">
        <div className="shortlist-bar">
          <h2>
            <span className="bar-title">{title}</span> <span>{results.length}</span>
          </h2>
          <div className="bar-actions">
            {searchShown ? (
              <form className="bar-search" onSubmit={submit}>
                <Search size={14} />
                <input
                  autoFocus
                  aria-label="Search shortlist"
                  placeholder="Search"
                  value={input}
                  maxLength={500}
                  onChange={(event) => setInput(event.target.value)}
                  onKeyDown={(event) => event.key === "Escape" && stopSearch()}
                  onBlur={() => !input && setSearchOpen(false)}
                />
              </form>
            ) : (
              <button className="icon-button" aria-label="Search" title="Search" onClick={() => setSearchOpen(true)}>
                <Search size={15} />
              </button>
            )}
            <button className={`button small secondary ${showFilters ? "is-active" : ""}`} onClick={() => setShowFilters(!showFilters)} aria-expanded={showFilters} aria-controls="shortlist-filters">
              <SlidersHorizontal size={13} />
              Filters
              {filterCount > 0 && <span className="filter-count">{filterCount}</span>}
              <ChevronDown size={12} />
            </button>
          </div>
        </div>
        {query && (
          <div className="interpretation">
            <button className="intent-chip" onClick={stopSearch} aria-label="Clear search">
              {query}
              <X size={11} />
            </button>
          </div>
        )}
        {showFilters && (
          <div id="shortlist-filters" className="filter-panel">
            <label>
              Discipline
              <select value={filters.capability ?? ""} onChange={(event) => setFilters({ ...filters, capability: event.target.value || null })}>
                <option value="">All disciplines</option>
                {CAPABILITIES.map((capability) => (
                  <option key={capability}>{capability}</option>
                ))}
              </select>
            </label>
            <label>
              Work status
              <select value={filters.workStatus ?? ""} onChange={(event) => setFilters({ ...filters, workStatus: event.target.value || null })}>
                <option value="">Any work status</option>
                {WORK_STATUSES.map((status) => (
                  <option key={status}>{status}</option>
                ))}
              </select>
            </label>
            <label>
              Profile type
              <select value={filters.type ?? ""} onChange={(event) => setFilters({ ...filters, type: event.target.value || null })}>
                <option value="">All profile types</option>
                {PROFILE_TYPES.map((type) => (
                  <option key={type}>{type}</option>
                ))}
              </select>
            </label>
            <button className="text-button" onClick={() => setFilters({})}>
              Reset filters
            </button>
          </div>
        )}
        {error ? (
          <div className="empty-state">
            <h3>Shortlist is unavailable.</h3>
            <p>Eligibility could not be checked. Try again shortly.</p>
          </div>
        ) : base === null && ids.length > 0 ? (
          <div className="empty-state">
            <p>Loading…</p>
          </div>
        ) : results.length > 0 ? (
          <div className="result-groups compact">
            <div className="profile-grid">
              {results.map((result, index) => (
                <LiveCard
                  key={result.id}
                  result={result}
                  index={index}
                  query=""
                  saved
                  onToggle={() => toggleLiveShortlist(result.id)}
                  onOpen={() => setSelected(result)}
                  menu={
                    collections.length > 0 && (
                      <details className="card-menu">
                        <summary aria-label={`Collections for ${result.name}`}>
                          <FolderPlus size={14} />
                        </summary>
                        <div className="card-menu-list">
                          {collections.map((collection) => (
                            <label key={collection.id}>
                              <input type="checkbox" checked={collection.ids.includes(result.id)} onChange={() => update((list) => toggleMember(list, collection.id, result.id))} /> {collection.name}
                            </label>
                          ))}
                        </div>
                      </details>
                    )
                  }
                />
              ))}
            </div>
          </div>
        ) : (
          <div className="empty-state">
            <h3>{plain && selection === "all" ? "Nothing saved yet." : "No matches."}</h3>
            <p>{plain && selection === "all" ? "Save people from Explore." : "Try fewer terms or fewer filters."}</p>
          </div>
        )}
        <LiveProfileDialog result={selected} onClose={() => setSelected(null)} saved={!!selected && ids.includes(selected.id)} onToggle={() => selected && toggleLiveShortlist(selected.id)} />
      </div>
    </div>
  );
}
