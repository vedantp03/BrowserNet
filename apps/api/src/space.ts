import { type Actor, type AppInfo, type PhoneConnector, type ProductCatalog, type PurchaseService, type PurchaseState, ServiceError, type StoreAccount, TEXT_AGENT, type TextHelperChooser, type TextLine } from "@browsernet/contracts";
import { openTextShopper, type TextShopper } from "@browsernet/texting";
import { type AgentRegistry, openAgentRegistry } from "./agents.ts";
import { type ApiAuth, createAuthenticator } from "./auth.ts";
import type { Closer } from "./closers.ts";
import { ApiError } from "./errors.ts";
import type { Phone } from "./phone.ts";
import type { Session } from "./people.ts";
import type { SecretFile } from "./secret-file.ts";
import { openTextHelpers, type TextHelperRegistry } from "./text-helpers.ts";

/** Everything that belongs to one owner. Two owners share none of it, so nothing here ever has to ask whose it is. */
export interface Space {
  service: PurchaseService;
  catalog: ProductCatalog;
  /** Null when the stores need no account of the owner's. */
  storeAccount: StoreAccount | null;
  texts: TextLine;
  helpers: TextHelperChooser;
  phone: PhoneConnector;
  agents: AgentRegistry;
}

/** Who sent a request, and the only space that it can reach. */
export interface Caller {
  actor: Actor;
  /** Null when it does not open right now. */
  space: Space | null;
  /** Set when somebody with an account sent it from their browser. */
  session: Session | null;
}

export const spaceUnavailable = (): ApiError => new ApiError(503, "UNAVAILABLE", "This account cannot be opened right now. Try again in a minute");

/** Null when the credential is no good. */
export type Identify = (authorization: string | undefined) => Promise<Caller | null>;

/** For a BrowserNet with one owner, who has a token that never changes. Throws when the credentials are unusable. */
export function onlyOwner(auth: ApiAuth, space: Space): Identify {
  const authenticate = createAuthenticator(auth);
  return async (authorization) => {
    const actor = authenticate(authorization);
    return actor && { actor, space, session: null };
  };
}

export interface SpaceOptions<P extends Phone> {
  service: PurchaseService;
  catalog: ProductCatalog;
  storeAccount: StoreAccount | null;
  owner: Actor;
  /** Set when there are other owners. */
  personId?: string;
  mode: AppInfo["mode"];
  limits: AppInfo["limits"];
  files: {
    /** The connected agents. */
    agents: SecretFile;
    /** The conversation by text. */
    texts: SecretFile;
    /** Which of the owner's agents answers their texts. */
    helper: SecretFile;
  };
  /** Where that agent keeps its own files. Null to do without one. */
  helperHome: string | null;
  /** The page with the owner's connections. Left out when their phone cannot open it. */
  connectionsUrl?: string;
  /** Whether Shop also stays connected when it is connected on that page. */
  isShopLasting?: boolean;
  /** How to start it. Only tests change it. */
  helperCommand?: string[];
  /** Connects the conversation to the owner's phone. */
  openPhone: (texts: TextShopper) => Promise<P>;
  closers: Closer[];
}

export interface OpenSpace<P extends Phone> extends Space {
  texts: TextShopper;
  helpers: TextHelperRegistry;
  phone: P;
}

/** What the owner has not said yes to. */
const UNDECIDED: PurchaseState[] = ["draft", "on_hold", "quoted", "awaiting_approval"];
const PAGE = 200;

/** Calls off what these agents still ask for, or the owner would go on hearing from an agent that they have disconnected. */
async function callOff(service: PurchaseService, owner: Actor, isTheirs: (agentId: string) => boolean): Promise<void> {
  for (let isFull = true; isFull; ) {
    const undecided = await service.listPurchases(owner, { states: UNDECIDED, limit: PAGE });
    const theirs = undecided.filter(({ agentId }) => isTheirs(agentId));
    isFull = undecided.length === PAGE && theirs.length > 0;
    for (const { id } of theirs) {
      await service.cancel(owner, id).catch((error: unknown) => {
        // It has moved on by itself.
        if (!(error instanceof ServiceError)) throw error;
      });
    }
  }
}

/** Opens what an owner has besides their purchases: agents, the conversation by text, and the phone that it goes to. */
export async function openSpace<P extends Phone>({ service, catalog, storeAccount, owner, personId, mode, limits, files, helperHome, connectionsUrl, isShopLasting, helperCommand, openPhone, closers }: SpaceOptions<P>): Promise<OpenSpace<P>> {
  let texts: TextShopper | null = null;
  const agents = await openAgentRegistry({ file: files.agents, ...(personId !== undefined && { personId }), onSignIn: ({ name }) => void texts?.announceAgent(name), onDisconnect: ({ id }) => callOff(service, owner, (agentId) => agentId === id) });
  closers.push(() => agents.close());
  // BrowserNet may have stopped between the two halves of a disconnect.
  await callOff(service, owner, (agentId) => agents.isDisconnected(agentId));
  const helpers = await openTextHelpers({ agents, file: files.helper, home: helperHome, limits, mode, ...(helperCommand && { command: helperCommand }) });
  let phone: P | null = null;
  const shopper = await openTextShopper({
    service,
    catalog,
    account: storeAccount,
    owner,
    limit: { perPurchase: limits.perPurchase, currency: limits.currency },
    agentName: (id) => agents.list().find((agent) => agent.id === id)?.name ?? (id === TEXT_AGENT.id ? TEXT_AGENT.name : "One of your agents"),
    helper: () => helpers.current(),
    phone: () => phone?.status() ?? null,
    ...(connectionsUrl !== undefined && { connectionsUrl, ...(isShopLasting && { lastingConnectUrl: connectionsUrl }) }),
    store: files.texts,
  });
  texts = shopper;
  closers.push(() => shopper.close());
  const opened = await openPhone(shopper);
  phone = opened;
  closers.push(opened.close);
  return { service, catalog, storeAccount, texts: shopper, helpers, phone: opened, agents };
}
