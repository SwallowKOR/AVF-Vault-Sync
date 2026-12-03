import { Notice, Setting } from "obsidian";
import type AVFSync from "./main";
import { VaultClient } from "./core/client";
import { decode64, encode64, fromBytes } from "./core/crypto";
import { directPins, openDirect } from "./rtc/direct";

type OwnerCode = { v: 1; address: string; serverKey: string; vault: string; secret: string; expires: number };
const prefix = "AVF-OWNER-1.";

export function readOwnerCode(input: string): OwnerCode {
  const code = input.trim();
  if (!code.startsWith(prefix) || code.length > 8192) throw Error("invalid_owner_code");
  let value: Partial<OwnerCode> | null;
  try { value = JSON.parse(fromBytes(decode64(code.slice(prefix.length)))); }
  catch { throw Error("invalid_owner_code"); }
  if (!value || value.v !== 1 || typeof value.address !== "string" ||
      typeof value.serverKey !== "string" || !/^[\w-]{87}$/.test(value.serverKey) ||
      typeof value.vault !== "string" || !/^[\w-]{1,128}$/.test(value.vault) ||
      typeof value.secret !== "string" || !/^[\w-]{43}$/.test(value.secret) ||
      encode64(decode64(value.secret)) !== value.secret || !Number.isSafeInteger(value.expires)) throw Error("invalid_owner_code");
  directPins(value.address);
  if (value.expires! <= Date.now() / 1000) throw Error("pairing_expired");
  return value as OwnerCode;
}

async function setUpOwner(plugin: AVFSync, value: string) {
  if (plugin.engine || plugin.profile.role) throw Error("already_enrolled");
  const code = readOwnerCode(value);
  const connection = await openDirect(code.address);
  try {
    // Save the public contact before the claim so normal enrollment can resume after a lost reply.
    await plugin.configure({ address: code.address, serverKey: code.serverKey, vault: code.vault, owner: plugin.keys.device });
    // Keep the invitation on this dedicated pinned channel, even if the user changes settings mid-request.
    await new VaultClient(raw => connection.request(raw), code.serverKey, code.vault, plugin.keys).claimOwner(code.secret);
  } finally { await connection.close(); }
  await plugin.enroll();
}

export function renderOnboarding(root: HTMLElement, plugin: AVFSync, redraw: () => void) {
  const en = plugin.language === "en";
  root.createEl("h3", { text: en ? "Set up this device" : "이 기기 시작하기" });
  let input: HTMLInputElement;
  const label = en ? "Setup code or connection details" : "설정 코드 또는 공개 접속 정보";
  new Setting(root).setName(label).setDesc(en
    ? "First device: paste the owner setup code from your server terminal. Joining another device: paste the public connection details from the vault owner."
    : "첫 기기는 서버 터미널의 소유자 설정 코드를 붙여 넣으세요. 추가 기기는 소유자가 공유한 공개 접속 정보를 붙여 넣으세요.")
    .addText(text => {
      input = text.inputEl;
      input.dataset.avfField = "setup-code";
      input.type = "password"; input.autocomplete = "off"; input.spellcheck = false;
      input.setAttribute("aria-label", label);
    });
  new Setting(root).addButton(button => button.setButtonText(en ? "Connect this device" : "이 기기 연결").onClick(async () => {
    const value = input.value.trim();
    button.setDisabled(true);
    try {
      if (value.startsWith(prefix)) {
        await setUpOwner(plugin, value);
        new Notice(en ? "Owner enrolled. Sync is active." : "소유자로 등록되었습니다. 동기화를 시작합니다.");
      } else {
        let contact;
        try { contact = JSON.parse(value); } catch { throw Error("invalid_setup_details"); }
        if (!contact || typeof contact.address !== "string" || typeof contact.vault !== "string" ||
            typeof contact.serverKey !== "string" || typeof contact.owner !== "string" || !/^[\w-]{87}$/.test(contact.owner)) {
          throw Error("invalid_setup_details");
        }
        await plugin.configure({ address: contact.address, serverKey: contact.serverKey, vault: contact.vault, owner: contact.owner });
        try { await plugin.enroll(); }
        catch (error) {
          if (!(error instanceof Error && error.message === "forbidden")) throw error;
          new Notice(en ? "Give your device card to the owner, then select Check approval and start sync." :
            "내 기기 카드를 소유자에게 전달하세요. 승인 후 ‘승인 확인 및 동기화 시작’을 누르세요.");
        }
      }
      input.value = "";
      redraw();
    } catch (error) { plugin.tell(error); button.setDisabled(false); }
  }));
}
