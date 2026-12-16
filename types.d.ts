declare module '@earendil-works/pi-coding-agent' {
    export const CONFIG_DIR_NAME: string
    export function getAgentDir(): string
    export function parseFrontmatter<T extends Record<string, unknown>>(
        content: string
    ): { frontmatter: T; body: string }
    export function getMarkdownTheme(): unknown
    export function withFileMutationQueue<T>(
        filePath: string,
        fn: () => Promise<T>
    ): Promise<T>

    export interface EventBus {
        emit(channel: string, data: unknown): void
        on(channel: string, handler: (data: unknown) => void): () => void
    }

    export interface ExtensionAPI {
        registerTool(tool: ToolDefinition): void
        registerCommand(
            name: string,
            opts: {
                description: string
                getArgumentCompletions?: (
                    argumentPrefix: string
                ) => Array<{ value: string; label: string; description?: string }>
                handler: (args: string, ctx: ExtensionCommandContext) => Promise<void>
            }
        ): void
        registerShortcut(
            shortcut: string,
            opts: {
                description?: string
                handler: (ctx: ExtensionContext) => Promise<void> | void
            }
        ): void
        on(event: string, handler: (event: any, ctx: any) => void): void
        registerMarkdownTransformer(
            transformer: (markdown: string, context: MarkdownTransformContext) => string
        ): void
        registerToolRenderer(
            resolver: (
                toolName: string,
                next: () =>
                    | {
                          renderShell?: unknown
                          renderCall?: (...args: any[]) => any
                          renderResult?: (...args: any[]) => any
                      }
                    | undefined
            ) =>
                | {
                      renderShell?: unknown
                      renderCall?: (...args: any[]) => any
                      renderResult?: (...args: any[]) => any
                  }
                | undefined
        ): void
        /** Persist a custom entry: session-stored, TUI-rendered, never in LLM context. */
        appendEntry<T = unknown>(customType: string, data?: T): void
        /** Register the TUI renderer for entries written through appendEntry. */
        registerEntryRenderer<T = unknown>(
            customType: string,
            renderer: EntryRenderer<T>
        ): void
        sendUserMessage(text: string, opts?: { deliverAs?: string }): void
        sendMessage<T = unknown>(
            message: Pick<CustomMessage<T>, 'customType' | 'content' | 'display' | 'details'>,
            opts?: { triggerTurn?: boolean; deliverAs?: 'steer' | 'followUp' | 'nextTurn' }
        ): void
        exec(
            command: string,
            args: string[],
            options?: { signal?: AbortSignal; timeout?: number; cwd?: string }
        ): Promise<{ stdout: string; stderr: string; code: number; killed: boolean }>
        setModel(model: unknown): Promise<boolean>
        setSessionName(name: string): void
        getSessionName(): string | undefined
        events: EventBus
    }

    export interface MarkdownTransformContext {
        messageType: string
        availableWidth: number
        isStreaming: boolean
    }

    /** Public surface of pi's assistant message row (patched by extensions). */
    export class AssistantMessageComponent {
        constructor(...args: any[])
        updateContent(...args: unknown[]): void
    }

    export function getSettingsListTheme(): import('@earendil-works/pi-tui').SettingsListTheme

    export function createBashToolDefinition(cwd: string, options?: unknown): ToolDefinition
    export function createEditToolDefinition(cwd: string, options?: unknown): ToolDefinition
    export function createFindToolDefinition(cwd: string, options?: unknown): ToolDefinition
    export function createGrepToolDefinition(cwd: string, options?: unknown): ToolDefinition
    export function createLsToolDefinition(cwd: string, options?: unknown): ToolDefinition
    export function createReadToolDefinition(cwd: string, options?: unknown): ToolDefinition
    export function createWriteToolDefinition(cwd: string, options?: unknown): ToolDefinition

    export interface ExtensionContext {
        cwd: string
        mode: string
        model?: Record<string, unknown>
        thinkingLevel?: import('@earendil-works/pi-agent-core').ThinkingLevel
        hasUI?: boolean
        isIdle(): boolean
        hasPendingMessages(): boolean
        abort(): void
        /** Fire-and-forget manual compaction (pi: CompactOptions). */
        compact(options?: {
            customInstructions?: string
            onComplete?: (result: unknown) => void
            onError?: (error: Error) => void
        }): void
        isProjectTrusted(): boolean
        getContextUsage(): {
            tokens: number | null
            contextWindow: number | null
            percent: number | null
        } | null
        scopedModels?: unknown[]
        modelRegistry?: {
            find?(provider: string, modelId: string): unknown
            getAvailable?(): unknown[]
        }
        sessionManager: {
            getBranch(): unknown[]
            getSessionId?(): string
            getSessionName?(): string
        }
        ui: {
            custom<T>(
                factory: (
                    tui: TuiHandle,
                    theme: Theme,
                    kb: unknown,
                    done: (value: T) => void
                ) => {
                    render: (width: number) => string[]
                    invalidate: () => void
                    handleInput: (data: string) => void
                    focused?: boolean
                    dispose?(): void
                }
            ): Promise<T>
            confirm(title: string, message: string): Promise<boolean>
            input(title: string): Promise<string | undefined>
            notify(message: string, severity: string): void
            setStatus?(key: string, text: string | undefined): void
        }
    }

    export interface ExtensionCommandContext extends ExtensionContext {
        newSession(opts: {
            withSession?: (ctx: ExtensionCommandContext) => void
        }): Promise<{ cancelled?: boolean }>
    }

    interface TuiHandle {
        requestRender(): void
        readonly terminal: { readonly rows: number }
    }

    /** Structural subset of the host's Theme class (pi's renderer-facing surface). */
    export interface Theme {
        fg(color: string, text: string): string
        bg(color: string, text: string): string
        bold(text: string): string
    }

    export interface CustomMessage<T = unknown> {
        role: 'custom'
        customType: string
        content:
            string | Array<{ type: string; text?: string; data?: string; mimeType?: string }>
        display: boolean
        details?: T
        timestamp: number
    }

    export interface CustomEntry<T = unknown> {
        type: 'custom'
        customType: string
        data?: T
        id: string
        parentId: string | null
        timestamp: string
    }

    /** Keybinding hints the host passes to a renderer; `Keybinding` ids are plain strings here. */
    export interface EntryRenderOptions {
        expanded: boolean
        keyText(keybinding: string): string
        keyHint(keybinding: string, description: string): string
    }

    export type EntryRenderer<T = unknown> = (
        entry: CustomEntry<T>,
        options: EntryRenderOptions,
        theme: Theme
    ) => import('@earendil-works/pi-tui').Component | undefined

    interface ToolDefinition {
        name: string
        label: string
        description: string
        parameters: unknown
        executionMode?: string
        execute(
            toolCallId: string,
            params: Record<string, any>,
            signal: AbortSignal | undefined,
            onUpdate: ((partial: any) => void) | undefined,
            ctx: ExtensionContext
        ): Promise<{
            content: Array<{ type: string; text: string }>
            details?: unknown
            isError?: boolean
        }>
        renderCall?(args: Record<string, any>, theme: Theme, context: unknown): unknown
        renderResult?(
            result: { content: Array<{ type: string; text?: string }>; details?: unknown },
            options: { expanded?: boolean },
            theme: Theme,
            context: unknown
        ): unknown
    }
}

declare module '@earendil-works/pi-tui' {
    export const CURSOR_MARKER: string
    export function renderFakeCursor(text: string): string
    export interface Component {
        render(width: number): string[]
        invalidate?(): void
        handleInput?(data: string): void
    }
    export class Text {
        constructor(text: string, x: number, y: number)
        render(width: number): string[]
    }
    export class Container {
        addChild(child: unknown): void
        render(width: number): string[]
        invalidate(): void
    }
    export interface SettingItem {
        id: string
        label: string
        description?: string
        currentValue: string
        values?: string[]
        submenu?: (
            currentValue: string,
            done: (selectedValue?: string, options?: { navigateTo?: string }) => void
        ) => Component
    }
    export interface SettingsListTheme {
        label: (text: string, selected: boolean) => string
        value: (text: string, selected: boolean) => string
        description: (text: string) => string
        cursor: string
        hint: (text: string) => string
    }
    export class SettingsList {
        constructor(
            items: SettingItem[],
            maxVisible: number,
            theme: SettingsListTheme,
            onChange: (id: string, newValue: string) => void,
            onCancel: () => void,
            options?: { enableSearch?: boolean }
        )
        updateValue(id: string, newValue: string): void
        selectItem(id: string): void
        invalidate(): void
        render(width: number): string[]
        handleInput(data: string): void
    }
    export class Markdown {
        constructor(text: string, x: number, y: number, theme: unknown)
        render(width: number): string[]
    }
    export class Spacer {
        constructor(lines: number)
    }
    export class Editor {
        constructor(tui: unknown, theme: EditorTheme)
        onSubmit: ((value: string) => void) | null
        setText(text: string): void
        handleInput(data: string): void
        render(width: number): string[]
    }
    export interface EditorTheme {
        borderColor: (s: string) => string
        selectList: {
            selectedPrefix: (t: string) => string
            selectedText: (t: string) => string
            description: (t: string) => string
            scrollInfo: (t: string) => string
            noMatch: (t: string) => string
        }
    }
    export const Key: {
        escape: string
        enter: string
        backspace: string
        up: string
        down: string
        left: string
        right: string
        tab: string
        home: string
        end: string
        pageUp: string
        pageDown: string
        shift(key: string): string
    }
    export function matchesKey(data: string, key: string): boolean
    export function decodeKittyPrintable(data: string): string | undefined
    export function visibleWidth(text: string): number
    export function truncateToWidth(
        text: string,
        maxWidth: number,
        ellipsis?: string,
        pad?: boolean
    ): string
    export function wrapTextWithAnsi(text: string, width: number): string[]
}

declare module '@earendil-works/pi-agent-core' {
    export type ThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'
    export interface AgentToolResult<T = unknown> {
        content: Array<{ type: string; text: string }>
        details?: T
        isError?: boolean
    }
}

declare module '@earendil-works/pi-ai' {
    export function StringEnum<T extends readonly string[]>(
        values: T,
        opts?: Record<string, unknown>
    ): unknown
    export function uuidv7(): string
    export interface Message {
        role: string
        content: Array<{
            type: string
            text?: string
            thinking?: string
            name?: string
            arguments?: Record<string, unknown>
            [key: string]: unknown
        }>
        usage?: {
            input?: number
            output?: number
            cacheRead?: number
            cacheWrite?: number
            cost?: { total?: number }
            totalTokens?: number
        }
        model?: string
        stopReason?: string
        errorMessage?: string
    }
}

declare module 'typebox' {
    interface SchemaOptions {
        description?: string
        default?: unknown
        minimum?: number
        minItems?: number
        additionalProperties?: boolean
    }
    interface TSchema {}
    export const Type: {
        Object(properties: Record<string, TSchema>, options?: SchemaOptions): TSchema
        String(options?: SchemaOptions): TSchema
        Number(options?: SchemaOptions): TSchema
        Boolean(options?: SchemaOptions): TSchema
        Array(item: TSchema, options?: SchemaOptions): TSchema
        Optional(schema: TSchema): TSchema
    }
}
