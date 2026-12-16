import { Bot, ChevronRight, Send, Sparkles, SquarePen, X } from "lucide-react";
import { Fragment, useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from "react";
import type { ControlCenterSnapshot } from "@federis/contracts";

import { answerFromSnapshot, askModel, buildSystemPrompt, isPromptEcho, loadGuardrails, QUICK_QUESTIONS, quickQuestionId, type CopilotPage, type CopilotTurn } from "../lib/copilot.js";
import { getCustomApiBearerToken } from "../lib/api.js";

// Federis Warden: a side panel that helps with the control plane. The four suggested
// questions are answered at once from the loaded control-center snapshot; anything else goes to a
// governed model that is given the live state and a map of the console's pages.

type Message = { role: "user" | "assistant"; content: string; status?: "denied" | "error" };

type AssistantPanelProps = {
  isOpen: boolean;
  onClose: () => void;
  userId?: string | undefined;
  bearerToken?: string | undefined;
  activeTenant?: string | undefined;
  activeRole?: string | undefined;
  controlCenter?: ControlCenterSnapshot | null | undefined;
  /** The console's pages as this person sees them: the Warden names them and offers to open them. */
  pages?: readonly CopilotPage[] | undefined;
  onNavigate?: ((pageId: string) => void) | undefined;
};

const WELCOME: Message = {
  role: "assistant",
  content: "Hi, I'm Federis Warden. Ask me about platform health, policies, guardrails, audit, models or providers, or where to do something in the console."
};

// --- A small markdown reader: headings, bullet and numbered lists, **bold**, `code`, _notes_ ---

const inline = (text: string): ReactNode =>
  text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g).map((part, index) => {
    if (part.startsWith("**") && part.endsWith("**") && part.length > 4) return <strong key={index}>{part.slice(2, -2)}</strong>;
    if (part.startsWith("`") && part.endsWith("`") && part.length > 2) return <code key={index}>{part.slice(1, -1)}</code>;
    return <Fragment key={index}>{part}</Fragment>;
  });

export const Markdown = ({ text }: { text: string }) => {
  const blocks: ReactNode[] = [];
  let list: { ordered: boolean; items: string[] } | null = null;
  const flush = () => {
    if (!list) return;
    const Tag = list.ordered ? "ol" : "ul";
    blocks.push(<Tag key={`l${blocks.length}`}>{list.items.map((item, index) => <li key={index}>{inline(item)}</li>)}</Tag>);
    list = null;
  };
  for (const raw of text.split("\n")) {
    const line = raw.trimEnd();
    const bullet = /^\s*[-*]\s+(.*)$/u.exec(line);
    const numbered = /^\s*\d+[.)]\s+(.*)$/u.exec(line);
    if (bullet || numbered) {
      const ordered = Boolean(numbered);
      if (list && list.ordered !== ordered) flush();
      list ??= { ordered, items: [] };
      list.items.push((bullet ?? numbered)![1]!);
      continue;
    }
    flush();
    if (!line.trim()) continue;
    const heading = /^#{1,4}\s+(.*)$/u.exec(line);
    if (heading) blocks.push(<h4 key={`h${blocks.length}`}>{inline(heading[1]!)}</h4>);
    else if (/^_[^_].*_$/u.test(line.trim())) blocks.push(<p key={`n${blocks.length}`} className="cop-note">{line.trim().slice(1, -1)}</p>);
    else blocks.push(<p key={`p${blocks.length}`}>{inline(line)}</p>);
  }
  flush();
  return <div className="cop-md">{blocks}</div>;
};

/** Pages whose name an answer mentions: offered as "Open …" buttons under it. */
export const mentionedPages = (content: string, pages: readonly CopilotPage[], limit = 3): CopilotPage[] =>
  pages.filter((page) => content.includes(page.label)).slice(0, limit);

const tokenFor = (bearerToken: string | undefined): string | undefined => {
  const explicit = bearerToken?.trim();
  if (explicit) return explicit;
  const configured = getCustomApiBearerToken().trim();
  return configured && configured !== "undefined" && configured !== "null" ? configured : undefined;
};

export const AssistantPanel = ({ isOpen, onClose, userId, bearerToken, activeTenant, activeRole, controlCenter, pages = [], onNavigate }: AssistantPanelProps) => {
  const [messages, setMessages] = useState<Message[]>([WELCOME]);
  const [inputText, setInputText] = useState("");
  const [thinking, setThinking] = useState(false);
  const endRef = useRef<HTMLDivElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const asked = messages.some((message) => message.role === "user");

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages, thinking]);
  useEffect(() => {
    if (isOpen) inputRef.current?.focus();
  }, [isOpen]);
  useEffect(() => () => abortRef.current?.abort(), []);

  const reply = (message: Message) => setMessages((current) => [...current, message]);

  const send = useCallback(
    async (question: string) => {
      const text = question.trim();
      if (!text || thinking) return;
      setMessages((current) => [...current, { role: "user", content: text }]);

      setThinking(true);
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;

      // The suggested questions need no model: the snapshot is the answer.
      const quick = quickQuestionId(text);
      const guardrails = await loadGuardrails();
      const instant = quick ? answerFromSnapshot(quick, controlCenter, guardrails) : undefined;
      if (instant) {
        reply({ role: "assistant", content: `${instant}\n\n_From the live control-center snapshot._` });
        setThinking(false);
        return;
      }

      try {
        const history: CopilotTurn[] = messages.filter((message) => message !== WELCOME && !message.status).map(({ role, content }) => ({ role, content }));
        const result = await askModel({
          system: buildSystemPrompt({ userId, tenant: activeTenant, role: activeRole, snapshot: controlCenter, pages, guardrails }),
          history,
          question: text,
          token: tokenFor(bearerToken),
          userId,
          signal: controller.signal
        });
        if (result.ok && isPromptEcho(result.content, pages)) {
          reply({ role: "assistant", content: "I don't have that list here. Open the page that holds it to see the full detail; I can point you to it if you tell me what you are looking for." });
        } else if (result.ok) {
          reply({ role: "assistant", content: result.content });
        } else if (result.status === 401) {
          reply({ role: "assistant", status: "error", content: "**Please sign in again.** Your session is no longer accepted by the platform." });
        } else if (result.status === 403 || /denied|policy/iu.test(result.message)) {
          reply({ role: "assistant", status: "denied", content: `**Blocked by policy.** ${result.message}` });
        } else {
          reply({ role: "assistant", status: "error", content: `**Warden could not get an answer.** ${result.message}\n\nThe four suggested questions still work: they read the live snapshot.` });
        }
      } catch (error) {
        if (error instanceof DOMException && error.name === "AbortError") return;
        reply({ role: "assistant", status: "error", content: `**Warden could not reach the platform.** ${error instanceof Error ? error.message : ""}`.trim() });
      } finally {
        setThinking(false);
      }
    },
    [thinking, controlCenter, messages, userId, activeTenant, activeRole, bearerToken, pages]
  );

  const submit = (event?: FormEvent) => {
    event?.preventDefault();
    const text = inputText.trim();
    if (!text) return;
    setInputText("");
    void send(text);
  };
  const onKey = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      submit();
    }
  };
  const reset = () => {
    abortRef.current?.abort();
    setThinking(false);
    setMessages([WELCOME]);
  };

  return (
    <aside className={`assistant-panel ${!isOpen ? "assistant-panel--closed" : ""}`} aria-label="Federis Warden" aria-hidden={!isOpen}>
      <header className="cop-head">
        <span className="cop-head__icon" aria-hidden="true"><Bot size={18} /></span>
        <div className="cop-head__text">
          <h2>Federis Warden</h2>
          <p>Helps with the control plane</p>
        </div>
        {asked && (
          <button type="button" className="cop-icon" onClick={reset} title="Start a new chat" aria-label="Start a new chat"><SquarePen size={16} /></button>
        )}
        <button type="button" className="cop-icon" onClick={onClose} title="Close" aria-label="Close Warden"><X size={18} /></button>
      </header>

      <div className="cop-messages" aria-live="polite">
        {messages.map((message, index) => {
          const open = message.role === "assistant" && onNavigate ? mentionedPages(message.content, pages) : [];
          return (
            <div key={index} className={`cop-msg cop-msg--${message.role}`} data-status={message.status}>
              {message.role === "assistant" ? (
                <>
                  <div className="cop-msg__label">
                    <Sparkles size={12} aria-hidden="true" />
                    {message.status === "denied" ? "Blocked" : message.status === "error" ? "Problem" : "Warden"}
                  </div>
                  <Markdown text={message.content} />
                  {open.length > 0 && (
                    <div className="cop-open">
                      {open.map((page) => (
                        <button key={page.id} type="button" onClick={() => onNavigate?.(page.id)}>
                          Open {page.label}
                          <ChevronRight size={13} aria-hidden="true" />
                        </button>
                      ))}
                    </div>
                  )}
                </>
              ) : (
                <p>{message.content}</p>
              )}
            </div>
          );
        })}
        {thinking && (
          <div className="cop-msg cop-msg--assistant cop-thinking" role="status">
            <span className="cop-spinner" aria-hidden="true" />
            Looking at the platform…
            <button type="button" onClick={() => { abortRef.current?.abort(); setThinking(false); }}>Cancel</button>
          </div>
        )}
        <div ref={endRef} />
      </div>

      {!asked && (
        <section className="cop-suggest" aria-label="Suggested questions">
          <h3>Try asking</h3>
          {QUICK_QUESTIONS.map((question) => (
            <button key={question.id} type="button" onClick={() => void send(question.text)} disabled={thinking}>
              {question.text}
            </button>
          ))}
        </section>
      )}

      <form className="cop-form" onSubmit={submit}>
        <textarea
          ref={inputRef}
          rows={1}
          value={inputText}
          onChange={(event) => setInputText(event.target.value)}
          onKeyDown={onKey}
          placeholder="Ask Warden about the control plane…"
          aria-label="Ask Warden"
          maxLength={2000}
          disabled={thinking}
        />
        <button type="submit" className="cop-send" disabled={thinking || !inputText.trim()} aria-label="Send"><Send size={15} /></button>
      </form>
    </aside>
  );
};
