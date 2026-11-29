import { Fragment, useEffect, useMemo, useState, type CSSProperties, type ReactNode } from "react";
import {
  atPath,
  checkMessages,
  resolve,
  writePath,
  type A2uiAction,
  type A2uiComponent,
  type A2uiSurface,
} from "./a2ui.ts";
import { Markdown } from "./ui.tsx";

const JUSTIFY: Record<string, string> = {
  start: "flex-start",
  center: "center",
  end: "flex-end",
  spaceBetween: "space-between",
  spaceAround: "space-around",
  spaceEvenly: "space-evenly",
  stretch: "stretch",
};
const ALIGN: Record<string, string> = { start: "flex-start", center: "center", end: "flex-end", stretch: "stretch" };

const GLYPHS: Record<string, string> = {
  check: "✓", close: "✕", add: "+", delete: "␡", download: "↓", upload: "↑", edit: "✎",
  error: "!", help: "?", info: "i", warning: "!", search: "⌕", settings: "⚙", home: "⌂",
  person: "◉", accountCircle: "◉", mail: "✉", call: "☎", calendarToday: "▦", event: "▦",
  folder: "▣", star: "★", favorite: "★", lock: "🔒", visibility: "◉", refresh: "↻",
  send: "→", arrowForward: "→", arrowBack: "←", menu: "≡", moreVert: "⋮", moreHoriz: "…",
  pause: "⏸", play: "▶", stop: "■", notifications: "◔", attachFile: "⎘",
};

/** Only http(s), data and same-host relative media render; anything else is dropped. */
function safeMediaUrl(value: unknown): string | undefined {
  const url = String(value ?? "").trim().replace(/[\t\n\r]/g, "");
  if (!url) return undefined;
  if (/^https?:\/\//i.test(url) && url.replace(/^https?:\/\//i, "").length > 0) return url;
  if (/^data:/i.test(url)) return url;
  if (url.startsWith("//") || url.startsWith("\\\\")) return undefined;
  if (/^[a-z][a-z0-9+.-]*:/i.test(url)) return undefined;
  return url;
}

interface RenderContext {
  surface: A2uiSurface;
  model: unknown;
  onAction?: (action: A2uiAction) => void;
  setModel: (next: unknown) => void;
}

interface Position {
  scope?: unknown;
  index?: number;
  depth: number;
}

function Children({ list, context, position }: { list: unknown; context: RenderContext; position: Position }): ReactNode {
  if (Array.isArray(list)) {
    return (
      <>
        {list.map((id, index) => (
          <Fragment key={`${String(id)}-${index}`}>
            {ComponentView({ id: String(id), context, position: { ...position, depth: position.depth + 1 } })}
          </Fragment>
        ))}
      </>
    );
  }
  if (list && typeof list === "object") {
    const template = list as { path?: unknown; componentId?: unknown };
    if (typeof template.path !== "string" || typeof template.componentId !== "string") return null;
    const items = atPath(context.model, template.path);
    if (!Array.isArray(items)) return null;
    return (
      <>
        {items.map((item, index) => (
          <Fragment key={`${template.componentId}-${index}`}>
            {ComponentView({
              id: template.componentId as string,
              context,
              position: { scope: item, index, depth: position.depth + 1 },
            })}
          </Fragment>
        ))}
      </>
    );
  }
  return null;
}

function ComponentView({ id, context, position }: { id: string; context: RenderContext; position: Position }): ReactNode {
  const component = context.surface.components[id];
  if (!component) return <div className="a2ui-missing" data-missing={id} />;
  const { scope, index } = position;
  const value = (key: string): unknown => resolve(component[key], context.model, scope, index);
  const text = (key: string): string => String(value(key) ?? "");
  const checks = checkMessages(component, context.model, scope, index);
  const weight = typeof component.weight === "number" ? component.weight : undefined;
  const style: CSSProperties | undefined = weight ? { flex: `${weight} 1 0` } : undefined;

  const shell = (className: string, children: ReactNode, shellStyle: CSSProperties | undefined = style): ReactNode => (
    <div className={`a2ui-node ${className}`} style={shellStyle} data-component={component.component}>
      {children}
      {checks.map((message) => <div className="a2ui-check" key={message}>{message}</div>)}
    </div>
  );

  switch (component.component) {
    case "Text": {
      const content = text("text");
      return shell("a2ui-text", component.variant === "caption"
        ? <div className="a2ui-caption">{content}</div>
        : <Markdown text={content} />);
    }
    case "Image": {
      const url = safeMediaUrl(value("url"));
      if (!url) return null;
      return shell("a2ui-image-node", (
        <img className={`a2ui-image a2ui-image-${String(component.variant ?? "mediumFeature")}`} src={url} alt={text("description")} loading="lazy" />
      ));
    }
    case "Icon": {
      const name = value("name");
      if (name && typeof name === "object" && "svgPath" in (name as Record<string, unknown>)) {
        return shell("a2ui-icon-node", (
          <svg className="a2ui-icon" viewBox="0 0 24 24" aria-hidden="true">
            <path d={String((name as { svgPath?: unknown }).svgPath ?? "")} />
          </svg>
        ));
      }
      return shell("a2ui-icon-node", <span className="a2ui-icon" role="img" aria-label={String(name ?? "icon")}>{GLYPHS[String(name)] ?? "•"}</span>);
    }
    case "Row":
      return shell("a2ui-row", <Children list={component.children} context={context} position={position} />, {
        ...style,
        justifyContent: JUSTIFY[String(component.justify ?? "start")],
        alignItems: ALIGN[String(component.align ?? "stretch")],
      });
    case "Column":
      return shell("a2ui-column", <Children list={component.children} context={context} position={position} />, {
        ...style,
        justifyContent: JUSTIFY[String(component.justify ?? "start")],
        alignItems: ALIGN[String(component.align ?? "stretch")],
      });
    case "List":
      return shell(`a2ui-list a2ui-list-${String(component.direction ?? "vertical")}`, <Children list={component.children} context={context} position={position} />);
    case "Card":
      return shell("a2ui-card", typeof component.child === "string"
        ? ComponentView({ id: component.child, context, position: { ...position, depth: position.depth + 1 } })
        : null);
    case "Divider":
      return shell("a2ui-divider-node", <div className={`a2ui-divider a2ui-divider-${String(component.axis ?? "horizontal")}`} />);
    case "Button": {
      const rawAction = component.action;
      const action = rawAction && typeof rawAction === "object" && !Array.isArray(rawAction)
        ? rawAction as Record<string, unknown>
        : undefined;
      const event = action?.event && typeof action.event === "object" && !Array.isArray(action.event)
        ? action.event as Record<string, unknown>
        : undefined;
      // Models often emit the shorthand `{ name }` or a `label` instead of the
      // Basic Catalog's `child` + `{ event: { name } }`. Accept both shapes; a
      // button with no name is inert, not a silent dead end.
      const name = typeof event?.name === "string" ? event.name : typeof action?.name === "string" ? action.name : undefined;
      const rawContext = event?.context ?? action?.context;
      const label = typeof component.label === "string"
        ? component.label
        : typeof component.text === "string"
          ? component.text
          : typeof component.title === "string"
            ? component.title
            : undefined;
      return shell("a2ui-button-wrap", (
        <button
          type="button"
          className={`a2ui-button a2ui-button-${String(component.variant ?? "default")}`}
          onClick={() => {
            if (!name) return;
            const payload = resolve(rawContext ?? {}, context.model, scope, index);
            context.onAction?.({
              name,
              context: payload && typeof payload === "object" ? payload as Record<string, unknown> : undefined,
            });
          }}
        >
          {typeof component.child === "string"
            ? ComponentView({ id: component.child, context, position: { ...position, depth: position.depth + 1 } })
            : label
              ? <span className="a2ui-button-label">{label}</span>
              : null}
        </button>
      ));
    }
    case "TextField": {
      const binding = component.value as Record<string, unknown> | undefined;
      const path = binding && typeof binding["@path"] === "string" ? binding["@path"] : undefined;
      const current = path ? atPath(context.model, path) : undefined;
      return shell("a2ui-field", (
        <>
          <label className="a2ui-label">{text("label")}</label>
          {component.variant === "longText" ? (
            <textarea className="a2ui-input" aria-label={text("label") || "Text"} rows={3} value={String(current ?? "")} placeholder={text("placeholder")} onChange={(change) => path && context.setModel(writePath(context.model, path, change.target.value))} />
          ) : (
            <input className="a2ui-input" aria-label={text("label") || "Text"} type={component.variant === "number" ? "number" : "text"} value={String(current ?? "")} placeholder={text("placeholder")} onChange={(change) => path && context.setModel(writePath(context.model, path, component.variant === "number" ? Number(change.target.value) : change.target.value))} />
          )}
        </>
      ));
    }
    case "CheckBox": {
      const binding = component.value as Record<string, unknown> | undefined;
      const path = binding && typeof binding["@path"] === "string" ? binding["@path"] : undefined;
      return shell("a2ui-field", (
        <label className="a2ui-checkbox">
          <input type="checkbox" checked={Boolean(path ? atPath(context.model, path) : value("value"))} onChange={(change) => path && context.setModel(writePath(context.model, path, change.target.checked))} />
          {text("label")}
        </label>
      ));
    }
    case "ChoicePicker": {
      const options = Array.isArray(component.options) ? component.options : [];
      const binding = component.value as Record<string, unknown> | undefined;
      const path = binding && typeof binding["@path"] === "string" ? binding["@path"] : undefined;
      const selected = path ? atPath(context.model, path) : value("value");
      const multiple = component.variant === "multipleSelection";
      return shell("a2ui-field", (
        <>
          {component.label ? <div className="a2ui-label">{text("label")}</div> : null}
          <div className="a2ui-chips">
            {options.map((option, optionIndex) => {
              const entry = option as { label?: unknown; value?: unknown };
              const optionValue = String(resolve(entry.value, context.model, scope, index) ?? "");
              const active = multiple ? Array.isArray(selected) && selected.includes(optionValue) : selected === optionValue;
              return (
                <button
                  key={`${optionValue}-${optionIndex}`}
                  type="button"
                  className={`a2ui-chip${active ? " active" : ""}`}
                  onClick={() => {
                    if (!path) return;
                    const next = multiple
                      ? active ? (selected as string[]).filter((entryValue) => entryValue !== optionValue) : [...(Array.isArray(selected) ? selected as string[] : []), optionValue]
                      : optionValue;
                    context.setModel(writePath(context.model, path, next));
                  }}
                >
                  {String(resolve(entry.label, context.model, scope, index) ?? optionValue)}
                </button>
              );
            })}
          </div>
        </>
      ));
    }
    case "Slider": {
      const binding = component.value as Record<string, unknown> | undefined;
      const path = binding && typeof binding["@path"] === "string" ? binding["@path"] : undefined;
      const current = Number(path ? atPath(context.model, path) : value("value") ?? 0);
      return shell("a2ui-field", (
        <input className="a2ui-slider" aria-label={text("label") || "Value"} type="range" min={Number(component.min ?? 0)} max={Number(component.max ?? 100)} value={current} onChange={(change) => path && context.setModel(writePath(context.model, path, Number(change.target.value)))} />
      ));
    }
    case "DateTimeInput": {
      const binding = component.value as Record<string, unknown> | undefined;
      const path = binding && typeof binding["@path"] === "string" ? binding["@path"] : undefined;
      const type = component.enableTime && !component.enableDate ? "time" : component.enableDate && !component.enableTime ? "date" : "datetime-local";
      return shell("a2ui-field", (
        <input className="a2ui-input" aria-label={text("label") || "Date and time"} type={type} value={String(path ? atPath(context.model, path) ?? "" : "")} onChange={(change) => path && context.setModel(writePath(context.model, path, change.target.value))} />
      ));
    }
    case "Tabs":
      return <TabsView component={component} context={context} position={position} checks={checks} />;
    case "Modal":
      return <ModalView component={component} context={context} position={position} checks={checks} />;
    default:
      return shell("a2ui-unknown", <div>{component.component}</div>);
  }
}

function TabsView({ component, context, position, checks }: {
  component: A2uiComponent;
  context: RenderContext;
  position: Position;
  checks: string[];
}): ReactNode {
  const [selected, setSelected] = useState(0);
  const tabs = Array.isArray(component.tabs) ? component.tabs : [];
  const active = tabs[selected] as { child?: unknown } | undefined;
  return (
    <div className="a2ui-node a2ui-tabs" data-component="Tabs">
      <div className="a2ui-tab-row" role="tablist">
        {tabs.map((tab, index) => {
          const entry = tab as { title?: unknown; child?: unknown };
          return (
            <button key={index} type="button" role="tab" aria-selected={index === selected} className={`a2ui-tab${index === selected ? " active" : ""}`} onClick={() => setSelected(index)}>
              {String(resolve(entry.title, context.model, position.scope, position.index) ?? "")}
            </button>
          );
        })}
      </div>
      {typeof active?.child === "string" ? ComponentView({ id: active.child, context, position: { ...position, depth: position.depth + 1 } }) : null}
      {checks.map((message) => <div className="a2ui-check" key={message}>{message}</div>)}
    </div>
  );
}

function ModalView({ component, context, position, checks }: {
  component: A2uiComponent;
  context: RenderContext;
  position: Position;
  checks: string[];
}): ReactNode {
  const [open, setOpen] = useState(false);
  return (
    <div className="a2ui-node a2ui-modal" data-component="Modal">
      <div onClickCapture={() => setOpen(true)}>
        {typeof component.trigger === "string" ? ComponentView({ id: component.trigger, context, position: { ...position, depth: position.depth + 1 } }) : null}
      </div>
      {open && (
        <div className="a2ui-modal-backdrop" onClick={() => setOpen(false)}>
          <div className="a2ui-modal-body" onClick={(click) => click.stopPropagation()}>
            <button type="button" className="a2ui-modal-close" aria-label="Close" onClick={() => setOpen(false)}>✕</button>
            {typeof component.content === "string" ? ComponentView({ id: component.content, context, position: { ...position, depth: position.depth + 1 } }) : null}
          </div>
        </div>
      )}
      {checks.map((message) => <div className="a2ui-check" key={message}>{message}</div>)}
    </div>
  );
}

/**
 * One A2UI surface. The component tree is the agent's; the material is the
 * Studio's. Input bindings write into a local copy of the data model so an
 * action can carry the resolved form state.
 */
export function A2uiSurfaceView({ surface, onAction }: {
  surface: A2uiSurface;
  onAction?: (action: A2uiAction) => void;
}): ReactNode {
  const [model, setModel] = useState(surface.dataModel);
  useEffect(() => {
    setModel(surface.dataModel);
  }, [surface.id, surface.dataModel]);
  const context = useMemo<RenderContext>(() => ({ surface, model, onAction, setModel }), [surface, model, onAction]);
  return (
    <div className="a2ui-surface" data-surface={surface.id} data-catalog={surface.catalogId}>
      {ComponentView({ id: "root", context, position: { depth: 0 } })}
    </div>
  );
}

export function A2uiSurfaces({ surfaces, onAction }: {
  surfaces: A2uiSurface[];
  onAction?: (action: A2uiAction) => void;
}): ReactNode {
  if (surfaces.length === 0) return null;
  return (
    <>
      {surfaces.map((surface) => <A2uiSurfaceView key={surface.id} surface={surface} onAction={onAction} />)}
    </>
  );
}
