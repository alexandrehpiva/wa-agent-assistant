import { ChatFileKind, type FileRef } from "@wa-agent/contracts";
import { chatFileUrl } from "../../api/client.js";
import { t } from "../../i18n/pt-BR.js";

/** The name and size of a file, as the card and the chips write them. */
export function FileLabel({ file }: { file: Pick<FileRef, "name" | "size"> }) {
  return (
    <span className="chat-file-label">
      <span className="chat-file-name">{file.name}</span>
      <span className="chat-file-size">{t.chat.file.size(file.size)}</span>
    </span>
  );
}

/** A player for a recorded or received audio; the file is asked for inline, which the server allows for audio only. */
export function AudioPlayer({ file, transcript }: { file: FileRef; transcript?: string | null }) {
  return (
    <div className="chat-audio">
      {/* biome-ignore lint/a11y/useMediaCaption: the transcript is written under the player when it is ready */}
      <audio
        className="chat-audio-player"
        controls
        preload="metadata"
        src={chatFileUrl(file.id, { inline: true })}
        aria-label={t.chat.file.audio(file.name)}
      />
      {transcript === undefined || transcript === null || transcript === "" ? null : (
        <p className="chat-transcript">
          <span className="chat-transcript-label">{t.chat.file.transcript}: </span>
          {transcript}
        </p>
      )}
    </div>
  );
}

/** A file in a message: a thumbnail for an image, a player for an audio, name, size and download for the rest. */
export function FileCardView({ file, transcript }: { file: FileRef; transcript?: string | null }) {
  if (!file.available) {
    return (
      <div className="chat-file chat-file-missing">
        <span className="chat-file-name">{file.name}</span>
        <span className="chat-file-size">{t.chat.file.unavailable}</span>
      </div>
    );
  }
  const url = chatFileUrl(file.id);
  if (file.kind === ChatFileKind.Audio) {
    return (
      <div className="chat-file chat-file-audio">
        <AudioPlayer file={file} transcript={transcript ?? null} />
        <a
          className="chat-file-download"
          href={url}
          download={file.name}
          aria-label={t.chat.file.downloadNamed(file.name)}
        >
          {t.chat.file.download}
        </a>
      </div>
    );
  }
  return (
    <div className="chat-file" data-kind={file.kind}>
      {file.kind === ChatFileKind.Image ? (
        <a
          href={url}
          download={file.name}
          className="chat-file-thumb"
          aria-label={t.chat.file.downloadNamed(file.name)}
        >
          <img src={url} alt={file.name} loading="lazy" />
        </a>
      ) : null}
      <div className="chat-file-row">
        <FileLabel file={file} />
        <a
          className="chat-file-download"
          href={url}
          download={file.name}
          aria-label={t.chat.file.downloadNamed(file.name)}
        >
          {t.chat.file.download}
        </a>
      </div>
    </div>
  );
}
