"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type FormEvent } from "react";
import {
  ArrowRight,
  Bookmark,
  Check,
  CheckCheck,
  ChevronDown,
  FolderPlus,
  Plus,
  Search,
  SlidersHorizontal,
  Sparkles,
  X,
} from "lucide-react";
import { profiles } from "@/lib/fixtures";
import {
  emptyFilters,
  interpretBrief,
  searchProfiles,
  type Filters,
} from "@/lib/search";
import {
  CAPABILITIES,
  PROFILE_TYPES,
  WORK_STATUSES,
  type Capability,
  type Profile,
} from "@/lib/types";
import { addCollection, COLLECTIONS_KEY, membersOf, parseCollections, removeCollection, toggleMember, type Collection } from "@/lib/collections";
import { Artwork } from "./artwork";
import { ProfileDialog } from "./profile-dialog";
import { useWorkspace } from "./workspace-provider";

const collectionListeners = new Set<() => void>();
const readCollections = () => {
  try {
    return localStorage.getItem(COLLECTIONS_KEY) ?? "[]";
  } catch {
    return "[]";
  }
};
let collectionsMemory: string | null = null;
function useCollections() {
  const raw = useSyncExternalStore(
    (notify) => {
      collectionListeners.add(notify);
      return () => void collectionListeners.delete(notify);
    },
    () => collectionsMemory ?? readCollections(),
    () => "[]",
  );
  const collections = useMemo(() => parseCollections(raw), [raw]);
  const update = useCallback((change: (list: Collection[]) => Collection[]) => {
    const next = JSON.stringify(change(parseCollections(collectionsMemory ?? readCollections())));
    collectionsMemory = next;
    try {
      localStorage.setItem(COLLECTIONS_KEY, next);
    } catch {
      // Storage unavailable: collections live for this tab only.
    }
    collectionListeners.forEach((notify) => notify());
  }, []);
  return { collections, update };
}

const examples = [
  "Type-led food packaging",
  "Freelance product designers",
  "Experimental motion",
];

export function Explore({
  shortlistOnly = false,
}: {
  shortlistOnly?: boolean;
}) {
  const { state, toggleShortlist } = useWorkspace();
  const [input, setInput] = useState("");
  const [query, setQuery] = useState("");
  const [filters, setFilters] = useState<Filters>(emptyFilters);
  const [showFilters, setShowFilters] = useState(false);
  const [muted, setMuted] = useState<string[]>([]);
  const [selected, setSelected] = useState<Profile | null>(null);
  const { collections, update: updateCollections } = useCollections();
  const [selection, setSelection] = useState("all");
  const [searchOpen, setSearchOpen] = useState(false);
  const [naming, setNaming] = useState(false);
  const [newName, setNewName] = useState("");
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
  const intent = interpretBrief(query);
  const pool = shortlistOnly
    ? profiles.filter((profile) => membersOf(collections, selection, state.shortlist).includes(profile.id))
    : profiles;
  const results = searchProfiles(pool, query, filters, muted);
  const interpreted = [
    ...(intent.freelance && !muted.includes("freelance") ? ["freelance"] : []),
    ...intent.types
      .map((type) => `type:${type}`)
      .filter((type) => !muted.includes(type)),
    ...intent.terms.filter((term) => !muted.includes(term)),
  ];
  const filterCount = Object.values(filters).filter(
    (value) => value !== "All" && value !== false,
  ).length;
  const groups = [
    {
      title: query ? "Strong matches" : "",
      results: results.filter(
        (result) =>
          result.profile.status === "Verified" && result.tier === "strong",
      ),
    },
    {
      title: "Possible matches",
      results: results.filter(
        (result) =>
          result.profile.status === "Verified" && result.tier === "weak",
      ),
    },
    {
      title: "Needs Review · not verified",
      results: results.filter(
        (result) => result.profile.status === "Needs Review",
      ),
    },
  ].filter((group) => group.results.length > 0);
  function search(value: string) {
    setInput(value);
    setQuery(value);
    setMuted([]);
  }
  function submit(event: FormEvent) {
    event.preventDefault();
    search(input);
  }
  function clear() {
    search("");
    setFilters(emptyFilters);
  }
  function removeTerm(term: string) {
    if (interpreted.length === 1) search("");
    else setMuted([...muted, term]);
  }

  const filtersButton = (
        <button
            className={`button small secondary ${showFilters ? "is-active" : ""}`}
            onClick={() => setShowFilters(!showFilters)}
            aria-expanded={showFilters}
            aria-controls="explore-filters"
          >
            <SlidersHorizontal size={13} />
            Filters
            {filterCount > 0 && (
              <span className="filter-count">{filterCount}</span>
            )}
            <ChevronDown size={12} />
          </button>
  );
  const searchOpenOrQuery = searchOpen || input.length > 0;
  const title = selection === "all" ? "Shortlist" : (collections.find((item) => item.id === selection)?.name ?? "Shortlist");

  const body = (
    <div className="explore-page page-enter">
      {shortlistOnly ? (
        <div className="shortlist-bar">
          <h2>
            <span className="bar-title">{title}</span> <span>{results.length}</span>
          </h2>
          <div className="bar-actions">
            {searchOpenOrQuery ? (
              <form className="bar-search" onSubmit={submit}>
                <Search size={14} />
                <input
                  id="brief-search"
                  ref={inputRef}
                  autoFocus
                  aria-label="Search shortlist"
                  placeholder="Search"
                  value={input}
                  onChange={(event) => setInput(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Escape") {
                      search("");
                      setSearchOpen(false);
                    }
                  }}
                  onBlur={() => !input && setSearchOpen(false)}
                  maxLength={500}
                />
              </form>
            ) : (
              <button className="icon-button" aria-label="Search" title="Search" onClick={() => setSearchOpen(true)}>
                <Search size={15} />
              </button>
            )}
            {filtersButton}
          </div>
        </div>
      ) : (
        <>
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
      </form>
      <div className="suggestions">
          {examples.map((example) => (
            <button key={example} onClick={() => search(example)}>
              {example}
            </button>
          ))}
        </div>
        </>
      )}
      {interpreted.length > 0 && (
        <div className="interpretation">
          {interpreted.map((term) => (
            <button
              key={term}
              className="intent-chip"
              onClick={() => removeTerm(term)}
              aria-label={`Remove ${term} from search`}
            >
              {term}
              <X size={11} />
            </button>
          ))}
          <button className="text-button" onClick={clear}>
            Clear
          </button>
        </div>
      )}
      {!shortlistOnly && (
      <div className="gallery-heading">
        <div>
          <h2>
            {query ? "Matches" : shortlistOnly ? "Shortlist" : "Explore"}{" "}
            <span>{results.length}</span>
          </h2>
        </div>
        <div className="gallery-controls">
          {filtersButton}
        </div>
      </div>
      )}
      {showFilters && (
        <div id="explore-filters" className="filter-panel">
          <label>
            Discipline
            <select
              value={filters.capability}
              onChange={(event) =>
                setFilters({
                  ...filters,
                  capability: event.target.value as Capability | "All",
                })
              }
            >
              <option value="All">All disciplines</option>
              {CAPABILITIES.map((capability) => (
                <option key={capability}>{capability}</option>
              ))}
            </select>
          </label>
          <label>
            Work status
            <select
              value={filters.workStatus}
              onChange={(event) =>
                setFilters({
                  ...filters,
                  workStatus: event.target.value as Filters["workStatus"],
                })
              }
            >
              <option value="All">Any work status</option>
              {WORK_STATUSES.map((status) => (
                <option key={status}>{status}</option>
              ))}
            </select>
          </label>
          <label>
            Profile type
            <select
              value={filters.type}
              onChange={(event) =>
                setFilters({
                  ...filters,
                  type: event.target.value as Filters["type"],
                })
              }
            >
              <option value="All">All profile types</option>
              {PROFILE_TYPES.map((type) => (
                <option key={type}>{type}</option>
              ))}
            </select>
          </label>
          <button
            className="text-button"
            onClick={() => setFilters(emptyFilters)}
          >
            Reset filters
          </button>
        </div>
      )}
      {results.length > 0 ? (
        <div className={shortlistOnly ? "result-groups compact" : "result-groups"}>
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
                {group.results.map(
                  ({ profile, reason, missingTerms }, index) => {
                    const saved = state.shortlist.includes(profile.id);
                    return (
                      <article
                        className="profile-card"
                        key={profile.id}
                        style={{ animationDelay: `${index * 45}ms` }}
                      >
                        <div className="card-work">
                          <button
                            className="work-open"
                            onClick={() => setSelected(profile)}
                            aria-label={`View ${profile.name}’s work`}
                          >
                            <Artwork
                              project={profile.projects[0]}
                              variation={index}
                            />
                            <span className="view-work">
                              View selected work <ArrowRight size={13} />
                            </span>
                          </button>
                          <button
                            className={`save-button ${saved ? "saved" : ""}`}
                            aria-label={`${saved ? "Remove" : "Save"} ${profile.name} ${saved ? "from" : "to"} shortlist`}
                            aria-pressed={saved}
                            onClick={() => toggleShortlist(profile.id)}
                          >
                            {saved ? (
                              <Check size={15} />
                            ) : (
                              <Bookmark size={15} />
                            )}
                          </button>
                          {shortlistOnly && collections.length > 0 && (
                            <details className="card-menu">
                              <summary aria-label={`Collections for ${profile.name}`}>
                                <FolderPlus size={14} />
                              </summary>
                              <div className="card-menu-list">
                                {collections.map((collection) => (
                                  <label key={collection.id}>
                                    <input
                                      type="checkbox"
                                      checked={collection.ids.includes(profile.id)}
                                      onChange={() => updateCollections((list) => toggleMember(list, collection.id, profile.id))}
                                    />{" "}
                                    {collection.name}
                                  </label>
                                ))}
                              </div>
                            </details>
                          )}
                          <span className="work-count">
                            {profile.projects.length} projects
                          </span>
                        </div>
                        <div className="profile-card-body">
                          <button
                            className="card-profile-link"
                            onClick={() => setSelected(profile)}
                          >
                            <span className={`avatar avatar-${index % 4}`}>
                              {profile.initials}
                            </span>
                            <span>
                              <strong>
                                {profile.name}
                                {profile.status === "Verified" && (
                                  <CheckCheck
                                    size={13}
                                    aria-label="Verified sample"
                                  />
                                )}
                              </strong>
                              <small>{profile.role}</small>
                            </span>
                            <ArrowRight className="profile-arrow" size={15} />
                          </button>
                          <div className="profile-meta">
                            <span>{profile.location}</span>
                            <span
                              className={
                                profile.workStatus === "Freelance"
                                  ? "work-status freelance"
                                  : "work-status"
                              }
                            >
                              <span />
                              {profile.workStatus === "Unknown"
                                ? "Status unknown"
                                : profile.workStatus}
                            </span>
                          </div>
                          <div className="tag-list">
                            {profile.capabilities.slice(0, 2).map((tag) => (
                              <span className="tag" key={tag}>
                                {tag}
                              </span>
                            ))}
                            {profile.capabilities.length > 2 && (
                              <span
                                className="tag tag-count"
                                title={profile.capabilities.slice(2).join(", ")}
                              >
                                +{profile.capabilities.length - 2}
                              </span>
                            )}
                          </div>
                          {profile.status === "Needs Review" && (
                            <p className="review-warning">
                              Needs Review · not verified
                            </p>
                          )}
                          {query && reason && (
                            <div className="match-reason">
                              <Sparkles size={12} />
                              <p>{reason}</p>
                            </div>
                          )}
                          {query && missingTerms.length > 0 && (
                            <p className="match-gaps">
                              No evidence matched: {missingTerms.join(", ")}
                            </p>
                          )}
                        </div>
                      </article>
                    );
                  },
                )}
              </div>
            </section>
          ))}
        </div>
      ) : (
        <div className="empty-state">
          <span className="empty-icon">
            {shortlistOnly ? <Bookmark size={25} /> : <Search size={25} />}
          </span>
          <h3>
            {shortlistOnly && !query && !filterCount
              ? "Nothing saved yet."
              : "No matches."}
          </h3>
          <p>
            {shortlistOnly && !query && !filterCount
              ? "Save people from Explore."
              : "Try fewer terms or fewer filters."}
          </p>
          {shortlistOnly && !query && !filterCount ? (
            <a className="button primary" href="/explore">
              Explore <ArrowRight size={14} />
            </a>
          ) : (
            <button className="button secondary" onClick={clear}>
              Clear
            </button>
          )}
        </div>
      )}
      <ProfileDialog profile={selected} onClose={() => setSelected(null)} />
    </div>
  );
  if (!shortlistOnly) return body;
  const shortlistedProfiles = profiles.filter((profile) => state.shortlist.includes(profile.id));
  return (
    <div className="shortlist-layout">
      <aside className="collections" aria-label="Collections">
        <button className={selection === "all" ? "collection active" : "collection"} onClick={() => setSelection("all")}>
          All <span>{shortlistedProfiles.length}</span>
        </button>
        {collections.map((collection) => (
          <button key={collection.id} className={selection === collection.id ? "collection active" : "collection"} onClick={() => setSelection(collection.id)}>
            <span className="collection-name">{collection.name}</span>
            <span>{membersOf(collections, collection.id, state.shortlist).length}</span>
          </button>
        ))}
        {naming ? (
          <form
            className="collection-new"
            onSubmit={(event) => {
              event.preventDefault();
              updateCollections((list) => addCollection(list, newName));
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
              updateCollections((list) => removeCollection(list, selection));
              setSelection("all");
            }}
          >
            Delete collection
          </button>
        )}
      </aside>
      {body}
    </div>
  );
}
