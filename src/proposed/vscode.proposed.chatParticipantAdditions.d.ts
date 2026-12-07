/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

declare module 'vscode' {
	export interface ThinkingDelta {
		readonly text?: string | string[];
		readonly id?: string;
		readonly metadata?: { readonly [key: string]: unknown };
	}

	export enum ChatQuestionType {
		Text = 1,
		SingleSelect = 2,
		MultiSelect = 3,
	}

	export interface ChatQuestionOption {
		readonly id: string;
		readonly label: string;
		readonly value: unknown;
	}

	export class ChatQuestion {
		readonly id: string;
		readonly type: ChatQuestionType;
		readonly title: string;
		readonly message?: string | MarkdownString;
		readonly options?: ChatQuestionOption[];
		readonly defaultValue?: unknown;
		readonly allowFreeformInput?: boolean;

		constructor(
			id: string,
			type: ChatQuestionType,
			title: string,
			options?: {
				readonly message?: string | MarkdownString;
				readonly options?: ChatQuestionOption[];
				readonly defaultValue?: unknown;
				readonly allowFreeformInput?: boolean;
			},
		);
	}

	export class ChatResponseThinkingProgressPart {
		value: string | string[];
		id?: string;
		metadata?: { readonly [key: string]: unknown };
		constructor(value: string | string[], id?: string, metadata?: { readonly [key: string]: unknown });
	}

	export class ChatToolInvocationPart {
		toolName: string;
		toolCallId: string;
		errorMessage?: string;
		invocationMessage?: string | MarkdownString;
		pastTenseMessage?: string | MarkdownString;
		originMessage?: string | MarkdownString;
		isComplete?: boolean;
		isConfirmed?: boolean;
		isError?: boolean;
		enablePartialUpdate?: boolean;
		presentation?: 'hidden' | 'hiddenAfterComplete';
		toolSpecificData?:
			| { readonly input: string; readonly output: readonly LanguageModelDataPart[] }
			| { readonly commandLine: { readonly original: string; readonly toolEdited?: string; readonly forDisplay?: string }; readonly language: string };

		constructor(toolName: string, toolCallId: string, errorMessage?: string);
	}

	export class ChatRequestTurn2 extends ChatRequestTurn {
		readonly id?: string;
		readonly modelId?: string;
		constructor(
			prompt: string,
			command: string | undefined,
			references: ChatPromptReference[],
			participant: string,
			toolReferences: readonly ChatLanguageModelToolReference[],
			editedFileEvents?: readonly unknown[],
			id?: string,
			modelId?: string,
		);
	}

	export class ChatResponseTurn2 {
		readonly response: ReadonlyArray<
			| ChatResponseMarkdownPart
			| ChatResponseFileTreePart
			| ChatResponseAnchorPart
			| ChatResponseCommandButtonPart
			| ChatResponseThinkingProgressPart
			| ChatToolInvocationPart
		>;
		readonly result: ChatResult;
		readonly participant: string;
		readonly command?: string;

		constructor(
			response: ReadonlyArray<
				| ChatResponseMarkdownPart
				| ChatResponseFileTreePart
				| ChatResponseAnchorPart
				| ChatResponseCommandButtonPart
				| ChatResponseThinkingProgressPart
				| ChatToolInvocationPart
			>,
			result: ChatResult,
			participant: string,
			command?: string,
		);
	}

	export interface ChatResponseStream {
		thinkingProgress(thinkingDelta: ThinkingDelta): void;
		questionCarousel(questions: ChatQuestion[], allowSkip?: boolean): Thenable<Record<string, unknown> | undefined>;
		push(part: ChatResponsePart | ChatToolInvocationPart | ChatResponseThinkingProgressPart): void;
	}
}
