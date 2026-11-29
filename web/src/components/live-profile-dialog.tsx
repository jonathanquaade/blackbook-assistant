"use client";

import { ArrowUpRight, Bookmark, Check, MapPin, Sparkles } from "lucide-react";
import type { LiveResult } from "@/lib/live/search";
import { hasSelectedWork } from "@/lib/live/project-work";
import { Modal } from "./modal";
import { WorkImage } from "./work-image";

export const notionUrl = (pageId: string) => `https://www.notion.so/${pageId.replace(/-/g, "")}`;

export function LiveProfileDialog({ result, onClose, saved = false, onToggle }: { result: LiveResult | null; onClose: () => void; saved?: boolean; onToggle?: () => void }) {
  const work = result?.projects.filter(hasSelectedWork) ?? [];
  const context = result?.projects.filter((project) => project.contextShot && project.images.length) ?? [];
  return (
    <Modal
      open={!!result}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={result?.name ?? "Profile"}
      description={result ? `Verified · rated ${result.rating} · from your Notion` : ""}
      wide
    >
      {result && (
        <div className="profile-detail">
          <div className="profile-intro">
            <div>
              <span className="eyebrow">{result.role}</span>
              <span className="location">
                <MapPin size={13} />
                {result.locations.join(", ") || "Location not recorded"}
                <span>·</span>
                {result.workStatus === "Unknown" ? "Work status unknown" : result.workStatus}
              </span>
            </div>
            <div className="profile-source-links">
              {onToggle && (
                <button className={saved ? "button secondary" : "button primary"} onClick={onToggle}>
                  {saved ? <Check size={15} /> : <Bookmark size={15} />} {saved ? "Shortlisted" : "Save to shortlist"}
                </button>
              )}
              {result.pageIds.map((pageId, index) => (
                <a key={pageId} className="button secondary" href={notionUrl(pageId)} target="_blank" rel="noreferrer">
                  {result.pageIds.length === 1 ? "Open in Notion" : `Open Notion source ${index + 1}`} <ArrowUpRight size={14} />
                </a>
              ))}
            </div>
          </div>
          <div className="tag-list">
            <span className="tag">Verified · {result.rating}</span>
            {result.capabilities.map((tag) => (
              <span className="tag" key={tag}>
                {tag}
              </span>
            ))}
          </div>
          {result.reason && (
            <section className="evidence-box">
              <h3>Why it matched</h3>
              <p>
                <Sparkles size={14} />
                {result.reason}
              </p>
              {result.matchedTerms.length > 0 && (
                <p>
                  <Check size={14} />
                  Found in the entry: {result.matchedTerms.join(", ")}
                </p>
              )}
            </section>
          )}
          <div className="section-heading">
            <h3>Selected work</h3>
            <span>{work.length} projects</span>
          </div>
          <div className="profile-projects">
            {[...work, ...context].map((project, index) => (
              <figure key={`${project.caption}-${index}`}>
                {project.images.length > 0 && (
                  <div className="profile-project-images">
                    {project.images.map((image, imageIndex) => (
                      <div key={`${image.pageId}/${image.file}`}>
                        <WorkImage
                          image={image}
                          alt={`${project.caption ?? `${result.name} work`}${project.images.length > 1 ? `, image ${imageIndex + 1}` : ""}`}
                        />
                        {image.source && (project.images.length > 1 || image.source !== project.link) && (
                          <small><a href={image.source} target="_blank" rel="noreferrer">Image source <ArrowUpRight size={11} /></a></small>
                        )}
                      </div>
                    ))}
                  </div>
                )}
                <figcaption>
                  <strong>{project.caption ?? "Uncaptioned work"}</strong>
                  {project.link && (
                    <small>
                      <a href={project.link} target="_blank" rel="noreferrer">
                        Source <ArrowUpRight size={11} />
                      </a>
                    </small>
                  )}
                  {project.media.map((url, mediaIndex) => (
                    <small key={url}>
                      <a href={url} target="_blank" rel="noreferrer">
                        Open media{project.media.length > 1 ? ` ${mediaIndex + 1}` : ""} <ArrowUpRight size={11} />
                      </a>
                    </small>
                  ))}
                </figcaption>
              </figure>
            ))}
          </div>
        </div>
      )}
    </Modal>
  );
}
