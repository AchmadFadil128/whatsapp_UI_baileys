"use client";

import { Fragment, type ReactNode } from "react";
import {
  parseMessageBlocks,
  type InlineNode,
  type MessageBlock,
} from "@/lib/message-formatter";

interface FormattedMessageTextProps {
  text: string;
  mentions?: Record<string, string>;
  resolveMentionName?: (id: string) => string | undefined;
  trailingSpacer?: boolean;
}

/**
 * Safely renders WhatsApp Markdown formatting, clickable links, and resolved contact mentions
 * as pure React elements (no dangerouslySetInnerHTML).
 */
export default function FormattedMessageText({
  text,
  mentions,
  resolveMentionName,
  trailingSpacer = false,
}: FormattedMessageTextProps) {
  const blocks = parseMessageBlocks(text);

  function resolveMentionDisplay(id: string, raw: string): string {
    if (id === "all") return "@all";
    const fromBackend = mentions?.[id];
    if (fromBackend && fromBackend.trim().length > 0) {
      return `@${fromBackend.trim()}`;
    }
    const fromClient = resolveMentionName?.(id);
    if (fromClient && fromClient.trim().length > 0 && fromClient !== id) {
      return `@${fromClient.trim()}`;
    }
    return raw;
  }

  function renderInline(nodes: InlineNode[], keyPrefix: string): ReactNode[] {
    return nodes.map((node, idx) => {
      const key = `${keyPrefix}-${idx}`;
      switch (node.type) {
        case "text":
          return <Fragment key={key}>{node.content}</Fragment>;
        case "bold":
          return (
            <strong key={key} className="wa-bold">
              {renderInline(node.children, key)}
            </strong>
          );
        case "italic":
          return (
            <em key={key} className="wa-italic">
              {renderInline(node.children, key)}
            </em>
          );
        case "strike":
          return (
            <del key={key} className="wa-strike">
              {renderInline(node.children, key)}
            </del>
          );
        case "code":
          return (
            <code key={key} className="wa-inline-code">
              {node.content}
            </code>
          );
        case "link":
          return (
            <a
              key={key}
              href={node.href}
              target="_blank"
              rel="noopener noreferrer"
              className="wa-link"
              onClick={(e) => e.stopPropagation()}
            >
              {node.label}
            </a>
          );
        case "mention": {
          const display = resolveMentionDisplay(node.id, node.raw);
          return (
            <span
              key={key}
              className={`wa-mention ${node.id === "all" ? "wa-mention-all" : ""}`}
              title={node.id !== "all" ? node.raw : undefined}
            >
              {display}
            </span>
          );
        }
      }
    });
  }

  function renderLines(lines: InlineNode[][], keyPrefix: string, addSpacer: boolean): ReactNode {
    return lines.map((lineNodes, idx) => {
      const isLastLine = idx === lines.length - 1;
      return (
        <Fragment key={`${keyPrefix}-l-${idx}`}>
          {renderInline(lineNodes, `${keyPrefix}-l-${idx}`)}
          {addSpacer && isLastLine && <span className="message-spacer" aria-hidden="true" />}
          {!isLastLine && <br />}
        </Fragment>
      );
    });
  }

  function renderBlock(block: MessageBlock, idx: number, isLastBlock: boolean): ReactNode {
    const key = `b-${idx}`;
    const shouldAddSpacer = trailingSpacer && isLastBlock;

    switch (block.type) {
      case "code_block":
        return (
          <Fragment key={key}>
            <pre className="wa-code-block">
              <code>{block.content}</code>
            </pre>
            {shouldAddSpacer && <span className="message-spacer" aria-hidden="true" />}
          </Fragment>
        );
      case "blockquote":
        return (
          <Fragment key={key}>
            <blockquote className="wa-blockquote">
              {renderLines(block.lines, key, false)}
            </blockquote>
            {shouldAddSpacer && <span className="message-spacer" aria-hidden="true" />}
          </Fragment>
        );
      case "bullet_list":
        return (
          <Fragment key={key}>
            <ul className="wa-list wa-ul">
              {block.items.map((itemNodes, itemIdx) => (
                <li key={`${key}-i-${itemIdx}`}>
                  {renderInline(itemNodes, `${key}-i-${itemIdx}`)}
                </li>
              ))}
            </ul>
            {shouldAddSpacer && <span className="message-spacer" aria-hidden="true" />}
          </Fragment>
        );
      case "numbered_list":
        return (
          <Fragment key={key}>
            <ol className="wa-list wa-ol" start={block.start}>
              {block.items.map((itemNodes, itemIdx) => (
                <li key={`${key}-i-${itemIdx}`}>
                  {renderInline(itemNodes, `${key}-i-${itemIdx}`)}
                </li>
              ))}
            </ol>
            {shouldAddSpacer && <span className="message-spacer" aria-hidden="true" />}
          </Fragment>
        );
      case "paragraph":
        return (
          <span key={key} className="wa-paragraph">
            {renderLines(block.lines, key, shouldAddSpacer)}
          </span>
        );
    }
  }

  if (blocks.length === 0) {
    return trailingSpacer ? <span className="message-spacer" aria-hidden="true" /> : null;
  }

  return (
    <>
      {blocks.map((block, idx) => renderBlock(block, idx, idx === blocks.length - 1))}
    </>
  );
}
