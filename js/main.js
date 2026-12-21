import { bindUi, showWebGpuWarning, paint } from "./ui.js";

bindUi();
showWebGpuWarning();
paint();

if (new URLSearchParams(location.search).has("stub")) {
  const chk = document.querySelector("#chk-stub");
  if (chk) chk.checked = true;
}
