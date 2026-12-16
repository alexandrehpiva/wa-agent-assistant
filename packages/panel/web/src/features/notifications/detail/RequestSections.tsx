import type { OwnerRequestDetail } from "../../../api/types.js";
import { t } from "../../../i18n/pt-BR.js";
import { formatSize } from "../../../i18n/size.js";

const text = t.notifications.detail;

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="detail-section">
      <h3>{title}</h3>
      {children}
    </section>
  );
}

/** A long text scrolls inside its box, shown exactly as written (line breaks kept); the keyboard can reach it to scroll. */
export function ScrollableText({
  label,
  className = "",
  children,
}: {
  label: string;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    // biome-ignore lint/a11y/noNoninteractiveTabindex: a long text scrolls inside its box, so the keyboard must reach it
    <section className={`detail-quote-text ${className}`.trim()} aria-label={label} tabIndex={0}>
      {children}
    </section>
  );
}

function AttachmentList({ attachments }: { attachments: OwnerRequestDetail["attachments"] }) {
  return (
    <ul className="detail-attachments">
      {attachments.map((file, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: two files may have the same name and the list never reorders
        <li key={`${index}-${file.name}`}>
          <span className="detail-file-name">{file.name}</span>
          <span className="detail-file-meta">
            {text.attachmentKinds[file.kind] ?? text.attachmentKinds.file},{" "}
            {file.sizeBytes === null ? text.sizeUnknown : formatSize(file.sizeBytes)}
          </span>
        </li>
      ))}
    </ul>
  );
}

/** Everything the daemon knows about the request, in the order the owner decides by: what, from whom, to whom, the exact text, the files, the two outcomes. */
export function RequestSections({ detail }: { detail: OwnerRequestDetail }) {
  const isQuestion = detail.kind === "question";
  return (
    <>
      <Section title={text.sections.what}>
        <p>{text.kindIs[detail.kind]}</p>
      </Section>
      <Section title={text.sections.origin}>
        <p>{detail.origin}</p>
      </Section>
      {detail.destination === null ? null : (
        <Section title={text.sections.destination}>
          <p>{detail.destination}</p>
        </Section>
      )}
      {detail.content === null ? null : (
        <Section title={isQuestion ? text.sections.contentQuestion : text.sections.contentSend}>
          {detail.content.untrusted ? <p className="detail-untrusted">{text.untrustedText}</p> : null}
          <blockquote className="detail-quote" data-untrusted={detail.content.untrusted ? "true" : undefined}>
            <ScrollableText label={isQuestion ? text.sections.contentQuestion : text.sections.contentSend}>
              {detail.content.text}
            </ScrollableText>
          </blockquote>
        </Section>
      )}
      {detail.options.length === 0 ? null : (
        <Section title={text.sections.options}>
          <ul className="detail-options">
            {detail.options.map((option, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: options may repeat and never reorder
              <li key={`${index}-${option}`}>{option}</li>
            ))}
          </ul>
        </Section>
      )}
      {detail.attachments.length === 0 ? null : (
        <Section title={text.sections.attachments}>
          <AttachmentList attachments={detail.attachments} />
        </Section>
      )}
      {detail.ifApprove === "" ? null : (
        <Section title={text.sections.ifApprove}>
          <p>{detail.ifApprove}</p>
        </Section>
      )}
      {detail.ifDeny === "" ? null : (
        <Section title={text.sections.ifDeny}>
          <p>{detail.ifDeny}</p>
        </Section>
      )}
      {detail.unknown === null ? null : (
        <Section title={text.sections.unknown}>
          <p>{detail.unknown}</p>
        </Section>
      )}
      {detail.warnings.length === 0 ? null : (
        <Section title={text.sections.warnings}>
          <ul className="detail-warnings">
            {detail.warnings.map((warning, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: warnings may repeat and never reorder
              <li key={`${index}-${warning}`}>{warning}</li>
            ))}
          </ul>
        </Section>
      )}
    </>
  );
}
