"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  ArrowRight,
  ArrowUp,
  Bookmark,
  Check,
  CheckCheck,
  ChevronDown,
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
import { Artwork } from "./artwork";
import { ProfileDialog } from "./profile-dialog";
import { useWorkspace } from "./workspace-provider";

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
  const inputRef = useRef<HTMLTextAreaElement>(null);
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
    ? profiles.filter((profile) => state.shortlist.includes(profile.id))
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

  return (
    <div className="explore-page page-enter">
      <form className="brief-box" onSubmit={submit}>
        <div className="brief-input">
          <Search size={20} />
          <textarea
            id="brief-search"
            ref={inputRef}
            aria-label="Describe the project"
            placeholder="Describe the project"
            value={input}
            onChange={(event) => setInput(event.target.value)}
            rows={2}
            maxLength={500}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                search(input);
              }
            }}
          />
        </div>
        <div className="brief-bottom">
          <span />
          <button
            type="submit"
            className="search-submit"
            aria-label="Search Blackbook"
          >
            <ArrowUp size={17} />
          </button>
        </div>
      </form>
      <div className="suggestions">
        {examples.map((example) => (
          <button key={example} onClick={() => search(example)}>
            {example}
            <ArrowUp size={11} />
          </button>
        ))}
      </div>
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
      <div className="gallery-heading">
        <div>
          <h2>
            {query ? "Matches" : shortlistOnly ? "Shortlist" : "Explore"}{" "}
            <span>{results.length.toString().padStart(2, "0")}</span>
          </h2>
        </div>
        <div className="gallery-controls">
          <label className="include-review">
            <input
              type="checkbox"
              checked={filters.includeNeedsReview}
              onChange={(event) =>
                setFilters({
                  ...filters,
                  includeNeedsReview: event.target.checked,
                })
              }
            />{" "}
            Include Needs Review
          </label>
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
        </div>
      </div>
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
        <div className="result-groups">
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
}
