"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { ChevronDown, Search, SlidersHorizontal, X } from "lucide-react";
import type { LiveBrief } from "@/lib/live/brief";
import type { LiveFilters, LiveResult } from "@/lib/live/search";
import { CAPABILITIES, PROFILE_TYPES, WORK_STATUSES } from "@/lib/types";
import { LiveCard } from "./live-card";
import { LiveProfileDialog } from "./live-profile-dialog";
import { toggleLiveShortlist, useLiveShortlist } from "@/lib/live-shortlist";

const examples = ["Type-led food packaging", "Fashion photography campaign", "3D product launch film"];

interface Response {
  mode: "hybrid" | "keyword";
  brief: LiveBrief;
  results: LiveResult[];
  ms: number;
  indexBuiltAt?: string | null;
  eligibilityCheckedAt?: string | null;
}

export function LiveExplore({ builtAt, entries }: { builtAt: string; entries: number }) {
  const [input, setInput] = useState("");
  const [query, setQuery] = useState("");
  const [filters, setFilters] = useState<LiveFilters>({});
  const [showFilters, setShowFilters] = useState(false);
  const [muted, setMuted] = useState<string[]>([]);
  const [data, setData] = useState<Response | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const [selected, setSelected] = useState<LiveResult | null>(null);
  const shortlisted = useLiveShortlist();
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key === "k") {
        event.preventDefault();
        inputRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const requestKey = JSON.stringify({ query, filters, muted });
  const loading = loadedKey !== requestKey;
  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/search", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: requestKey,
      signal: controller.signal,
    })
      .then(async (response) => {
        if (!response.ok) throw new Error((await response.json()).error ?? "Search failed");
        setData(await response.json());
        setError(null);
      })
      .catch((reason) => {
        if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : "Search failed");
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoadedKey(requestKey);
      });
    return () => controller.abort();
  }, [requestKey]);

  const brief = data?.brief;
  const interpreted = brief
    ? [
        ...(brief.freelance ? ["freelance"] : []),
        ...brief.types.map((type) => `type:${type}`),
        ...brief.locations.map((location) => `location:${location}`),
        ...(brief.boostLocations ?? []).map((location) => `prefer:${location}`),
        ...brief.terms,
      ]
    : [];
  const results = data?.results ?? [];
  const strong = results.filter((result) => result.tier === "strong");
  const weak = results.filter((result) => result.tier === "weak");
  const filterCount = Object.values(filters).filter(Boolean).length;
  const groups = [
    {
      title: query ? "Strong matches" : "",
      results: strong,
    },
    {
      title: "Possible matches",
      results: weak,
    },
  ].filter((group) => group.results.length > 0);

  function search(value: string) {
    setInput(value);
    setQuery(value.trim());
    setMuted([]);
  }
  function submit(event: FormEvent) {
    event.preventDefault();
    search(input);
  }
  function clear() {
    search("");
    setFilters({});
  }
  function removeTerm(term: string) {
    if (interpreted.length === 1) search("");
    else setMuted([...muted, term]);
  }
  const stamp = (iso: string) => new Date(iso).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const built = stamp(builtAt);

  return (
    <div className="explore-page page-enter">
      <form className="brief-box" onSubmit={submit}>
        <Search size={15} />
        <input
          id="brief-search"
          ref={inputRef}
          aria-label="Describe the project"
          placeholder="Describe the project"
          value={input}
          onChange={(event) => setInput(event.target.value)}
          maxLength={500}
        />
        {data?.mode === "keyword" && <small className="keyword-flag">Keyword search</small>}
      </form>
      <div className="suggestions">
        {examples.map((example) => (
          <button key={example} onClick={() => search(example)}>
            {example}
          </button>
        ))}
      </div>
      {query && interpreted.length > 0 && (
        <div className="interpretation">
                    {interpreted.map((term) => (
            <button key={term} className="intent-chip" onClick={() => removeTerm(term)} aria-label={`Remove ${term} from search`}>
              {term}
              <X size={11} />
            </button>
          ))}
          <button className="text-button" onClick={clear}>
            Clear
          </button>
        </div>
      )}
      <div className="gallery-heading">
        <div>
          <h2>
            {query ? "Matches" : "Explore"} <span>{results.length}</span>
          </h2>
          <p>
            Index {built} · {entries} entries
            {data?.eligibilityCheckedAt ? ` · checked ${stamp(data.eligibilityCheckedAt)}` : ""}
          </p>
        </div>
        <div className="gallery-controls">
          <button
            className={`button small secondary ${showFilters ? "is-active" : ""}`}
            onClick={() => setShowFilters(!showFilters)}
            aria-expanded={showFilters}
            aria-controls="explore-filters"
          >
            <SlidersHorizontal size={13} />
            Filters
            {filterCount > 0 && <span className="filter-count">{filterCount}</span>}
            <ChevronDown size={12} />
          </button>
        </div>
      </div>
      {showFilters && (
        <div id="explore-filters" className="filter-panel">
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
          <h3>Search is unavailable.</h3>
          <p>{error}</p>
        </div>
      ) : loading && !data ? (
        <div className="empty-state">
          <p>Loading…</p>
        </div>
      ) : results.length > 0 ? (
        <div className={`result-groups ${loading ? "is-loading" : ""}`}>
          {query && strong.length === 0 && (
            <div className="result-group-heading">
              <h3>No strong match</h3>
              <p>Closest entries below.</p>
            </div>
          )}
          {groups.map((group) => (
            <section key={group.title} aria-label={group.title}>
              {group.title && (
                <div className="result-group-heading">
                  <h3>
                    {group.title} <span>{group.results.length}</span>
                  </h3>
                </div>
              )}
              <div className="profile-grid">
                {group.results.map((result, index) => {
                  return (
                    <LiveCard
                      key={result.id}
                      result={result}
                      index={index}
                      query={query}
                      saved={shortlisted.includes(result.id)}
                      onToggle={() => toggleLiveShortlist(result.id)}
                      onOpen={() => setSelected(result)}
                    />
                  );
                })}
              </div>
            </section>
          ))}
        </div>
      ) : (
        <div className="empty-state">
          <span className="empty-icon">
            <Search size={25} />
          </span>
          <h3>No matches.</h3>
          <p>Try fewer terms or fewer filters.</p>
          <button className="button secondary" onClick={clear}>
            Clear
          </button>
        </div>
      )}
      <LiveProfileDialog result={selected} onClose={() => setSelected(null)} saved={!!selected && shortlisted.includes(selected.id)} onToggle={() => selected && toggleLiveShortlist(selected.id)} />
    </div>
  );
}
