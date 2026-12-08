/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

declare module 'vscode' {
	export interface ChatRequest {
		readonly id?: string;
	}

	export interface ChatContext {
		readonly yieldRequested?: boolean;
	}

	export interface LanguageModelToolInvocationOptions<T> {
		chatRequestId?: string;
		preToolUseResult?: {
			permissionDecision?: 'allow' | 'deny' | 'ask';
			permissionDecisionReason?: string;
		};
	}

	export interface DynamicChatParticipantProps {
		name: string;
		publisherName: string;
		description?: string;
		fullName?: string;
	}

	export namespace chat {
		export function createDynamicChatParticipant(
			id: string,
			dynamicProps: DynamicChatParticipantProps,
			handler: ChatRequestHandler,
		): ChatParticipant;
	}
}
