import { headers } from "next/headers";
import { ApiError, createApi, errorMessage } from "./api";
import { Home, type InitialPage } from "./home";
import { readCard } from "./read-card";
import { cardTab, registerUrl, sections, type Query } from "./navigation";
import { upstream } from "./upstream";

export default async function Page({ searchParams }: { searchParams: Promise<Query> }) {
  const query = await searchParams;
  const view = query.view === "password" ? "password" : sections.find((section) => section.id === query.view)?.id ?? "active";
  const requestHeaders = await headers();
  const api = createApi(() => {}, (path, init) => upstream(path, init, requestHeaders));

  let initial: InitialPage = { session: null, view };
  try {
    const account = await api.profile();
    initial = { session: account, view };
    const selection = typeof query.risk === "string"
      ? { riskId: query.risk, versionId: typeof query.version === "string" ? query.version : undefined }
      : undefined;
    const reviewUnavailable = view === "review" && !account.isReviewer;
    if ((reviewUnavailable && !selection?.versionId) || (view === "accounts" && !account.isAdmin)) {
      initial = { ...initial, error: "Раздел недоступен для вашей роли." };
    } else if (view === "accounts") {
      initial.accounts = await api.accounts();
    } else if (view === "groups") {
      initial.groups = await api.groups();
    } else if (view === "profile") {
      if (!account.mustChangePassword) initial.mcpToken = await api.mcpTokenStatus();
    } else if (view !== "password") {
      const listQuery = registerUrl(view, query);
      const [list, participants, groups] = await Promise.all([
        reviewUnavailable ? { view: "review" as const, items: [] } : api.risks(listQuery),
        api.participants(), api.groups(),
      ]);
      initial.register = { list, participants, groups, filters: Object.fromEntries(listQuery) };
      if (selection) {
        initial.register.card = await readCard(api, selection);
        initial.register.selection = selection;
        initial.register.tab = cardTab(query.tab);
      } else if (view === "mine" && typeof query.focusProposal === "string") {
        initial.register.focusProposal = query.focusProposal;
      }
    }
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) initial = { session: "guest", view };
    else if (error instanceof ApiError && error.code === "PASSWORD_CHANGE_REQUIRED") initial = { session: "password", view };
    else initial = { ...initial, error: errorMessage(error), retry: true };
  }
  return <Home initial={initial} />;
}
