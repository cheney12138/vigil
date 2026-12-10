import type { DingtalkCardAction } from '../domain/dingtalk-card-action.js';
import type {
  DingtalkStreamConfig,
  OutboundChannelDispatchResult,
  OutboundNotifyChannelConfig,
  OutboundNotifyMessage,
  RemoteNotifyConfig,
} from '../domain/remote-notify.js';

export interface OutboundNotifierPort {
  send(
    channel: OutboundNotifyChannelConfig,
    message: OutboundNotifyMessage,
    options?: { readonly timeoutMs?: number },
  ): Promise<OutboundChannelDispatchResult>;
}

export interface RemoteNotifyConfigStorePort {
  load(): RemoteNotifyConfig;
  save(next: RemoteNotifyConfig): RemoteNotifyConfig;
}

export interface DingtalkCardDecisionEvent {
  readonly requestId: string;
  readonly sessionId: string;
  readonly cwd?: string;
  readonly action: DingtalkCardAction;
  readonly userId?: string;
  readonly outTrackId: string;
  readonly isTestCard?: boolean;
  readonly reason: string;
}

export interface DingtalkCardDecisionAck {
  readonly applied: boolean;
  readonly message: string;
}

export interface DingtalkInboundMessageEvent {
  readonly senderStaffId?: string;
  readonly senderNick?: string;
  readonly conversationId?: string;
  readonly conversationType?: '1' | '2';
  readonly text: string;
  readonly sessionWebhook?: string;
}

export interface DingtalkApprovalCardInput {
  readonly requestId: string;
  readonly sessionId: string;
  readonly projectName: string;
  readonly agentType?: string;
  readonly cwd?: string;
  readonly toolName?: string;
  readonly command?: string;
  readonly summary: string;
  readonly riskLevel?: 'low' | 'medium' | 'high';
  readonly presentationMode?: string;
  readonly expiresAt: number;
  readonly title?: string;
  readonly subtitle?: string;
}

export interface DingtalkStreamBridgePort {
  start(config: DingtalkStreamConfig | undefined): void;
  updateConfig(config: DingtalkStreamConfig | undefined): void;
  stop(): void;
  isConnected(): boolean;
  sendApprovalCard(
    input: DingtalkApprovalCardInput,
  ): Promise<readonly OutboundChannelDispatchResult[]>;
  sendTestCard(): Promise<readonly OutboundChannelDispatchResult[]>;
  updateCardResolved(outTrackId: string, statusText: string): Promise<boolean>;
  replySessionWebhook?(sessionWebhook: string, text: string): Promise<boolean>;
}
