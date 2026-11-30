"use client";

import { ArrowRight, Bookmark, Check, CheckCheck, Sparkles } from "lucide-react";
import type { LiveResult } from "@/lib/live/search";
import { hasSelectedWork } from "@/lib/live/project-work";
import { WorkImage } from "./work-image";

const initials = (name: string) =>
  name
    .split(/\s+/)
    .map((part) => part[0])
    .slice(0, 2)
    .join("")
    .toUpperCase();

function cover(result: LiveResult) {
  return (
    result.projects.find((project) => !project.contextShot && project.images.length) ??
    result.projects.find((project) => project.images.length)
  );
}

export function LiveCard({
  result,
  index,
  query,
  saved,
  onToggle,
  onOpen,
  menu,
}: {
  result: LiveResult;
  index: number;
  query: string;
  saved: boolean;
  onToggle: () => void;
  onOpen: () => void;
  menu?: React.ReactNode;
}) {
  const project = cover(result);
                  const workCount = result.projects.filter(hasSelectedWork).length;
  return (
                    <article className="profile-card" style={{ animationDelay: `${index * 45}ms` }}>
                      <div className="card-work">
                        <button className="work-open" onClick={onOpen} aria-label={`View ${result.name}’s work`}>
                          <WorkImage
                            image={project?.images[0]}
                            alt={project?.caption ?? `${result.name} work`}
                            emptyLabel={workCount ? "Work links in profile" : undefined}
                          />
                          <span className="view-work">
                            View selected work <ArrowRight size={13} />
                          </span>
                        </button>
                        <button
                          className={`save-button ${saved ? "saved" : ""}`}
                          aria-label={`${saved ? "Remove" : "Save"} ${result.name} ${saved ? "from" : "to"} shortlist`}
                          aria-pressed={saved}
                          onClick={onToggle}
                        >
                          {saved ? <Check size={15} /> : <Bookmark size={15} />}
                        </button>
                        {menu}
                        <span className="work-count">{workCount} projects</span>
                      </div>
                      <div className="profile-card-body">
                        <button className="card-profile-link" onClick={onOpen}>
                          <span className={`avatar avatar-${index % 4}`}>{initials(result.name)}</span>
                          <span>
                            <strong>
                              {result.name}
                              <CheckCheck size={13} aria-label={`Verified, rated ${result.rating}`} />
                            </strong>
                            <small>{result.role}</small>
                          </span>
                          <ArrowRight className="profile-arrow" size={15} />
                        </button>
                        <div className="profile-meta">
                          <span>{result.locations.join(", ") || "Location not recorded"}</span>
                          <span className={result.workStatus === "Freelance" ? "work-status freelance" : "work-status"}>
                            <span />
                            {result.workStatus === "Unknown" ? "Status unknown" : result.workStatus}
                          </span>
                        </div>
                        <div className="tag-list">
                          <span className="tag">Rated {result.rating}</span>
                          {result.capabilities.slice(0, 2).map((tag) => (
                            <span className="tag" key={tag}>
                              {tag}
                            </span>
                          ))}
                          {result.capabilities.length > 2 && (
                            <span className="tag tag-count" title={result.capabilities.slice(2).join(", ")}>
                              +{result.capabilities.length - 2}
                            </span>
                          )}
                        </div>
                        {query && result.reason && (
                          <div className="match-reason">
                            <Sparkles size={12} />
                            <p>{result.reason}</p>
                          </div>
                        )}
                      </div>
                    </article>
  );
}
