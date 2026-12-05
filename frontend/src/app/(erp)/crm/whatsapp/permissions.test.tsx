import { describe, it, expect, vi, beforeEach } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

let granted: string[] = [];
let permIsAdmin = false;
let sessionUser: { id: string; is_superadmin?: boolean; is_system_admin?: boolean } = {
  id: "u1",
  is_superadmin: false,
  is_system_admin: false,
};

vi.mock("@/hooks/usePermissions", () => ({
  usePermissions: () => ({
    loaded: true,
    isAdmin: permIsAdmin,
    isSuperadmin: !!sessionUser.is_superadmin,
    can: (c: string) => permIsAdmin || granted.includes(c),
    holds: (c: string) => !!sessionUser.is_superadmin || granted.includes(c),
  }),
}));
vi.mock("next-auth/react", () => ({
  useSession: () => ({ data: { user: sessionUser, access_token: "tok" } }),
}));
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(window.location.search),
}));

let lastWs: { onopen?: () => void; onclose?: () => void; onmessage?: (e: { data: string }) => void; close: () => void; send: () => void; readyState: number } | null = null;
vi.mock("@/lib/wsTicket", () => ({
  openTicketedSocket: (_url: string, setup: (ws: WebSocket) => void) => {
    lastWs = { close: vi.fn(), send: vi.fn(), readyState: 1 };
    setup(lastWs as unknown as WebSocket);
    return () => { lastWs = null; };
  },
}));

const getStatus = vi.fn();
const listSessions = vi.fn();
const createSession = vi.fn();
const activateSession = vi.fn();
const requestPairingCode = vi.fn();
const logoutSession = vi.fn();
const deleteSession = vi.fn();
const getConversations = vi.fn();
const getSignature = vi.fn();

vi.mock("@/lib/api", () => ({
  whatsappApi: {
    getStatus: (...a: unknown[]) => getStatus(...a),
    listSessions: (...a: unknown[]) => listSessions(...a),
    createSession: (...a: unknown[]) => createSession(...a),
    activateSession: (...a: unknown[]) => activateSession(...a),
    requestPairingCode: (...a: unknown[]) => requestPairingCode(...a),
    logoutSession: (...a: unknown[]) => logoutSession(...a),
    deleteSession: (...a: unknown[]) => deleteSession(...a),
    getConversations: (...a: unknown[]) => getConversations(...a),
    getSignature: (...a: unknown[]) => getSignature(...a),
  },
  aiApi: {},
  authApi: { me: () => Promise.resolve({ data: {} }) },
}));
vi.mock("@/components/crm/CrmContextPanel", () => ({ default: () => null }));
vi.mock("@/components/crm/FollowUpButton", () => ({ default: () => null }));
vi.mock("@/components/ai/ReplyPromptButton", () => ({ default: () => null }));
vi.mock("@/components/crm/ScheduleSendModal", () => ({ default: () => null }));
vi.mock("emoji-picker-react", () => ({ default: () => null }));

import WhatsAppPage from "./page";

beforeEach(() => {
  granted = [];
  permIsAdmin = false;
  sessionUser = { id: "u1", is_superadmin: false, is_system_admin: false };
  lastWs = null;
  vi.clearAllMocks();
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal("confirm", vi.fn(() => true));
  getStatus.mockResolvedValue({
    data: {
      status: "waiting_for_qr",
      is_connected: false,
      qr_code: "data:image/png;base64,QR1",
      pairing_code: null,
    },
  });
  listSessions.mockResolvedValue({
    data: [
      { id: "default", status: "ready", number: "628111", name: "Main", active: true },
      { id: "sales", status: "standby", number: "628222", name: "Sales", active: false },
    ],
  });
  createSession.mockResolvedValue({ data: { id: "marketing", active: false } });
  activateSession.mockResolvedValue({ data: { id: "sales", active: true } });
  requestPairingCode.mockResolvedValue({ data: { code: "ABCD1234" } });
  logoutSession.mockResolvedValue({ data: { id: "default", number: null } });
  deleteSession.mockResolvedValue({ data: { removed: "default", active: "sales" } });
  getConversations.mockResolvedValue({ data: [], headers: {} });
  getSignature.mockResolvedValue({ data: { signature: "— Staff", name: "Staff" } });
});

describe("CRM WhatsApp pairing and session permissions", () => {
  it("without WhatsApp access, blocks the inbox and hides pairing and session controls", async () => {
    granted = ["crm:view_own"];
    render(<WhatsAppPage />);
    expect(await screen.findByText("No access to the WhatsApp inbox")).toBeTruthy();
    expect(screen.queryByLabelText("WhatsApp number")).toBeNull();
    expect(screen.queryByRole("button", { name: /Scan QR to connect/ })).toBeNull();
    expect(getStatus).not.toHaveBeenCalled();
    expect(listSessions).not.toHaveBeenCalled();
  });

  it("non-admin user with crm:view_whatsapp can scan QR, pair by phone, and receive qr_update", async () => {
    granted = ["crm:view_whatsapp"];
    render(<WhatsAppPage />);

    const scanBtn = await screen.findByRole("button", { name: /Scan QR to connect/ });
    expect(screen.getByLabelText("WhatsApp number")).toBeTruthy();

    fireEvent.click(scanBtn);
    expect(await screen.findByAltText("WhatsApp QR")).toHaveAttribute("src", "data:image/png;base64,QR1");

    fireEvent.click(screen.getByRole("button", { name: /Link with phone number instead/ }));
    fireEvent.change(screen.getByLabelText("WhatsApp number with country code"), {
      target: { value: "6281234567890" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Get code" }));

    await waitFor(() => expect(requestPairingCode).toHaveBeenCalledWith("6281234567890"));
    expect(await screen.findByText("ABCD-1234")).toBeTruthy();

    // Closing then receiving a qr_update over WS reopens the QR dialog with the fresh QR.
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByAltText("WhatsApp QR")).toBeNull());
    lastWs?.onmessage?.({ data: JSON.stringify({ type: "qr_update", qr: "data:image/png;base64,QR2" }) });
    expect(await screen.findByAltText("WhatsApp QR")).toHaveAttribute("src", "data:image/png;base64,QR2");
  });

  it("non-admin user with crm:view_whatsapp can switch, add, log out, and remove sessions", async () => {
    granted = ["crm:view_whatsapp"];
    getStatus.mockResolvedValue({
      data: { status: "ready", number: "628111", name: "Main", is_connected: true },
    });
    render(<WhatsAppPage />);

    const select = await screen.findByLabelText("WhatsApp number");
    await waitFor(() => expect((select as HTMLSelectElement).options.length).toBe(2));

    // Switch session
    fireEvent.change(select, { target: { value: "sales" } });
    await waitFor(() => expect(activateSession).toHaveBeenCalledWith("sales"));

    // Add session (creates and activates it, then opens QR dialog)
    fireEvent.click(screen.getByRole("button", { name: "Add a WhatsApp number" }));
    fireEvent.change(screen.getByLabelText("New number name"), { target: { value: "marketing" } });
    fireEvent.click(screen.getByRole("button", { name: "Add number" }));
    await waitFor(() => {
      expect(createSession).toHaveBeenCalledWith("marketing");
      expect(activateSession).toHaveBeenCalledWith("marketing");
    });
    fireEvent.click(await screen.findByRole("button", { name: "Close" }));

    // Log out active session (also opens QR dialog)
    fireEvent.click(await screen.findByRole("button", { name: "Log out default" }));
    await waitFor(() => expect(logoutSession).toHaveBeenCalledWith("default"));
    fireEvent.click(await screen.findByRole("button", { name: "Close" }));

    // Delete active session
    fireEvent.click(await screen.findByRole("button", { name: "Remove default" }));
    await waitFor(() => expect(deleteSession).toHaveBeenCalledWith("default"));
  });

  it("system_admin without crm:view_whatsapp can manage sessions without fetching conversations", async () => {
    granted = ["system:admin"];
    getStatus.mockResolvedValue({
      data: { status: "ready", number: "628111", name: "Main", is_connected: true },
    });
    render(<WhatsAppPage />);

    expect(await screen.findByLabelText("WhatsApp number")).toBeTruthy();
    await waitFor(() => expect(listSessions).toHaveBeenCalled());
    expect(getConversations).not.toHaveBeenCalled();
  });
});
