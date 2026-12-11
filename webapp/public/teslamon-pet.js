import {createTeslaMonLocalPlayer} from './teslamon-local-player.js?v=20261209-aura-thumbnail-choices';
import {interpretTeslaMon,parseTeslaMonVideoPreview} from './teslamon-intent.js?v=20261209-aura-search';
import {createGeminiOwnerPlaybackRouter,matchGeminiVideoChooserDismissIntent,matchGeminiVideoChooserOrdinalIntent,matchGeminiVideoPlaybackControlIntent} from './teslamon-gemini-playback.js?v=20261210-aura-handsfree-startup';
import {matchExplicitFullscreenIntent} from './teslamon-gemini-fullscreen.js';
import {isTeslaMonAudiobookResumeCommand,resumeTeslaMonAudiobook} from './teslamon-audiobook-command.js?v=6';
import {parseTeslaMonDeviceUrl} from './teslamon-device-url.js?v=20261105-mac-mcp1';
import {parseTeslaMonVideoUrl} from './teslamon-video-url.js?v=20261105-universal1';
import {createTeslaMonAura,createTeslaMonCommandPreviewView} from './teslamon-aura.js?v=20261210-aura-voice-navigation';
import {createTeslaMonCloudWake} from './teslamon-cloud-wake.js?v=20261210-aura-private-tool-feedback';
import {createTeslaMonCommandPreview} from './teslamon-command-preview.js?v=20261210-aura-voice-navigation';
import {createTeslaMonAutoSend} from './teslamon-auto-send.js';
import {createTeslaMonCapture} from './teslamon-capture.js?v=20261204-command-preview';
import {
  GEMINI_COMMAND_STT_LABEL,
  GEMINI_COMMAND_STT_MODEL_ID,
  createTeslaMonGeminiCommandSttCapture,
  formatGeminiCommandSttError,
} from './teslamon-gemini-command-stt.js?v=20261210-aura-private-tool-feedback';
import {
  GEMINI_LIVE_MODEL_3_8,
  GEMINI_LIVE_MODEL_4,
  createTeslaMonGeminiFullscreenRouter,
  createTeslaMonGeminiLiveClient,
  formatGeminiFullscreenMessage,
  isAllowedGeminiFullscreenLocation,
  renderGeminiGroundingList,
  normalizeGeminiLiveCapabilities,
} from './teslamon-gemini-live.js?v=20261210-aura-handsfree-startup';
import {createTeslaMonLocalStt} from './teslamon-local-stt.js?v=20261204-command-preview';
import {bindTeslaMonCaptureButton} from './teslamon-capture-binding.js?v=20261208-aura-playback-feedback';
import {createTeslaMonHandsFree} from './teslamon-handsfree.js?v=20261207-voice-mode1';
import {createTeslaMonSilenceMonitor} from './teslamon-silence-monitor.js';
import {getTeslaMonPetMotion} from './teslamon-pet-motion.js?v=20261024-poses1';
import {shouldDismissTeslaMon} from './teslamon-presence.js';
import {ORDINARY_BROWSER_CONVERSATION_SEAM,detectOrdinaryBrowserHint,resolveOrdinaryBrowserVoiceAutostart} from './teslamon-ordinary-autostart.js?v=20261210-aura-handsfree-startup';
import {createSpokenPublicSearchConfirmationController} from './teslamon-public-search-confirm.js?v=20261210-aura-handsfree-startup';
import {TESLAMON_WAKE_KEYWORDS, normalizeTeslaMonWakeKeywords, restoreTeslaMonWakeKeywords, stripTeslaMonWakePhrasePrefix, teslaMonWakePhraseLabel} from './teslamon-wake-phrases.js?v=20261025-mycroft-rhasspy1';

if(['stream.ameshalex.com','teslamon-stage.ameshalex.com'].includes(location.hostname)&&location.protocol==='https:'){
  const urlDeviceCommand=parseTeslaMonDeviceUrl(location.pathname);
  const urlVideoCommand=urlDeviceCommand?null:parseTeslaMonVideoUrl(location.pathname);
  if(urlVideoCommand||urlDeviceCommand)try{history.replaceState(history.state,'','/'+location.search+location.hash);}catch{}
  const pet=document.createElement('aside');
  pet.id='teslamonPet';
  pet.setAttribute('aria-label','TeslaMon playback assistant');
  pet.innerHTML=[
    '<div class="tm-shell">',
      '<button type="button" id="tmHandle" aria-label="Drag TeslaMon to move" title="Drag to move, or use arrow keys when focused">⠿</button>',
      '<button type="button" id="tmFace" aria-label="TeslaMon puppy — open or close controls" aria-expanded="false" aria-controls="tmPanel">',
        // Original vector puppy: crisp at icon size, with no font or image request.
        `<svg class="tm-puppy" viewBox="0 0 104 100" aria-hidden="true" focusable="false" xmlns="http://www.w3.org/2000/svg">
          <ellipse cx="53" cy="94" rx="33" ry="4" fill="#07121c" opacity=".28"/>
          <g stroke="#593522" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">
            <g class="tm-pose tm-pose-sit">
              <path class="tm-tail" d="M73 79 Q94 83 94 62 Q84 66 82 73 L72 72" fill="#d99444"/>
              <path d="M35 62 Q25 72 30 87 Q35 94 52 91 Q72 95 77 85 Q80 73 69 62" fill="#eeb65d"/>
              <path d="M44 68 Q52 63 61 69 L64 87 Q52 93 40 86Z" fill="#fff0cd" stroke="none"/>
              <path d="M37 76 L36 88 M66 76 L68 88" fill="none"/>
              <ellipse cx="35" cy="89" rx="11" ry="6" fill="#fff0cd"/>
              <ellipse cx="69" cy="89" rx="11" ry="6" fill="#fff0cd"/>
              <path d="M31 89v3 M37 89v3 M66 89v3 M72 89v3" stroke-width="1.4"/>
            </g>
            <g class="tm-pose tm-pose-stand">
              <g class="tm-speed-lines" stroke="#ffdd87" stroke-width="3" fill="none" stroke-linecap="round">
                <path d="M8 72 H22 M4 82 H20 M84 62 H98"/>
              </g>
              <path class="tm-tail-stand" d="M75 66 Q91 65 95 52 Q100 58 95 71 Q89 80 75 78Z" fill="#d99444"/>
              <path d="M31 56 Q24 62 27 73 Q32 80 52 80 Q74 80 78 72 Q81 61 70 56Z" fill="#eeb65d"/>
              <path d="M43 60 Q52 57 62 60 L65 75 Q53 81 42 75Z" fill="#fff0cd" stroke="none"/>
              <g class="tm-run-leg tm-run-leg-back">
                <path d="M30 73 L28 93 Q31 98 40 95 L42 74Z" fill="#d99a4d"/>
                <ellipse cx="33" cy="95" rx="9" ry="4" fill="#fff0cd"/>
              </g>
              <g class="tm-run-leg tm-run-leg-front">
                <path d="M66 73 L71 93 Q75 99 81 94 L77 72Z" fill="#eeb65d"/>
                <ellipse cx="76" cy="95" rx="9" ry="4" fill="#fff0cd"/>
              </g>
              <path d="M43 74 L41 94 M60 74 L61 94" fill="none"/>
              <ellipse cx="41" cy="95" rx="8" ry="4" fill="#fff0cd"/>
              <ellipse cx="62" cy="95" rx="8" ry="4" fill="#fff0cd"/>
            </g>
            <g class="tm-head">
              <path d="M33 61 Q51 71 71 61 L70 69 Q51 77 34 69Z" fill="#55b7b0"/>
              <circle class="tm-tag" cx="52" cy="72" r="5" fill="#ffe190"/>
              <path d="M24 28 Q26 13 43 14 L49 8 L51 14 Q72 10 81 28 L81 46 Q78 66 53 68 Q27 66 23 49Z" fill="#f5c674"/>
              <path d="M26 24 Q15 17 10 34 Q4 53 17 59 Q25 61 27 46 L32 29Z" fill="#a76635"/>
              <path d="M77 24 Q88 17 94 34 Q100 53 87 59 Q79 61 77 46 L72 29Z" fill="#a76635"/>
              <path d="M18 30 Q13 40 16 48 M86 30 Q91 40 88 48" stroke="#ce914d" stroke-width="3" fill="none"/>
              <path d="M49 20 Q45 35 46 45 L58 45 Q59 33 54 20Z" fill="#fff0cd" stroke="none"/>
              <ellipse cx="38" cy="39" rx="6.5" ry="9" fill="#2c2422" stroke="none"/>
              <ellipse cx="66" cy="39" rx="6.5" ry="9" fill="#2c2422" stroke="none"/>
              <circle cx="36" cy="36" r="2.4" fill="white" stroke="none"/>
              <circle cx="64" cy="36" r="2.4" fill="white" stroke="none"/>
              <path d="M33 26 Q37 23 42 26 M62 26 Q67 23 71 26" fill="none"/>
              <path d="M40 52 Q52 47 64 52 Q62 65 52 65 Q42 65 40 52Z" fill="#593522"/>
              <path d="M47 58 Q52 55 57 58 L57 63 Q52 70 47 63Z" fill="#ee8e91" stroke-width="1.5"/>
              <path d="M52 59v4" stroke="#bf5e70" stroke-width="1.2"/>
              <path d="M52 46 C34 39 27 51 35 57 Q44 63 52 54 Q60 63 69 57 C77 51 70 39 52 46Z" fill="#fff0cd" stroke="none"/>
              <path d="M45 46 Q52 42 59 46 Q60 50 52 53 Q44 50 45 46Z" fill="#2c2422" stroke="none"/>
              <path d="M49 46h4" stroke="#fff" stroke-width="1.5"/>
              <path d="M52 53v2 Q47 60 41 56 M52 55 Q57 60 63 56" fill="none" stroke-width="1.7"/>
            </g>
          </g>
        </svg>`,
      '</button>',
      '<button type="button" id="tmDisable" aria-label="Turn off TeslaMon and microphone" title="Turn off TeslaMon"><span aria-hidden="true">×</span></button>',
    '</div>',
    '<button type="button" id="tmRestore" hidden aria-label="Enable TeslaMon (drag to move)" title="Enable TeslaMon · drag to move">🐾</button>',
    '<section class="tm-panel" id="tmPanel" hidden aria-label="TeslaMon controls">',
      '<div class="tm-head"><strong>TeslaMon</strong>',
        '<button id="tmClose" type="button" aria-label="Close">×</button></div>',
      '<form id="tmForm"><label class="tm-visually-hidden" for="tmText">Command</label>',
        '<input id="tmText" type="text" autocomplete="off" maxlength="220"',
        ' aria-describedby="tmAutoSendHelp" placeholder="Play video or control lights…" />',
        '<button id="tmSend" type="submit">Send</button></form>',
      '<p id="tmAutoSendHelp">Automatically sends after 2 seconds of no changes.</p>',
      '<div class="tm-voice-row"><label for="tmVoiceMode" class="tm-visually-hidden">Voice mode</label>',
      '<select id="tmVoiceMode"><option value="off">Voice Off</option><option value="local">Local</option><option value="gemini">Gemini</option></select>',
      '<button id="tmMic" type="button">Hold to talk</button></div>',
      '<p id="tmVoiceModeNote" role="status" aria-live="polite"></p>',
      '<p id="tmCloudSttNotice" class="tm-gemini-note" hidden role="status" aria-live="polite"></p>',
      '<p id="tmState" role="status" aria-live="polite">Connecting to this tab…</p>',
      '<div id="tmPanelCommandPreview" hidden></div>',
      '<section class="tm-gemini-live" id="tmGeminiLive" hidden aria-label="Gemini Live voice assistant">',
        '<div class="tm-gemini-head"><strong>Gemini Live</strong>',
          '<span id="tmGeminiBadge" class="tm-gemini-badge" data-state="idle">Idle</span></div>',
        '<div class="tm-gemini-settings" id="tmGeminiSettings">',
          '<label for="tmGeminiModel"><strong>Live model</strong>',
            '<select id="tmGeminiModel" aria-describedby="tmGeminiSettingsHelp"></select></label>',
          '<label for="tmGeminiThinking"><strong>Thinking</strong>',
            '<select id="tmGeminiThinking" aria-describedby="tmGeminiSettingsHelp"></select></label>',
          '<p id="tmGeminiSessionHelp" class="tm-gemini-note" hidden></p>',
          '<p id="tmGeminiSettingsHelp" class="tm-gemini-note">Changing these settings ends an active session. Your choice applies the next time you talk.</p>',
        '</div>',
        '<p id="tmGeminiCapabilityNote" class="tm-gemini-note" role="status" aria-live="polite" hidden></p>',
        '<p class="tm-gemini-note">Parked use only. Starting Gemini sends mic audio to Google to detect the wake phrase.</p>',
        '<button id="tmGeminiStart" type="button">Start Gemini (parked)</button>',
        '<div hidden aria-hidden="true">',
        '<label class="tm-gemini-parked" for="tmGeminiParked">',
          '<input id="tmGeminiParked" type="checkbox" />',
          '<span>I am parked (required)</span></label>',
        '<label class="tm-gemini-parked" id="tmGeminiHandsFreeLabel" for="tmGeminiHandsFree">',
          '<input id="tmGeminiHandsFree" type="checkbox" role="switch" disabled />',
          '<span>Hands-free after wake word (local wake · cloud Live after wake)</span></label>',
        '<label class="tm-gemini-parked" id="tmGeminiFullscreenLabel" for="tmGeminiFullscreen" hidden>',
          '<input id="tmGeminiFullscreen" type="checkbox" role="switch" disabled />',
          '<span>Allow fullscreen commands (this tab only · fullscreen enter/exit only)</span></label>',
        '</div>',
        '<div class="tm-gemini-controls">',
          '<button id="tmGeminiTalk" type="button" disabled>Hold to talk (Gemini Live)</button>',
          '<button id="tmGeminiStop" type="button" disabled>Stop</button>',
        '</div>',
        '<p id="tmGeminiCloudNotice" class="tm-gemini-note" hidden role="status" aria-live="polite"></p>',
        '<p id="tmGeminiState" role="status" aria-live="polite">Confirm you are parked to enable Gemini Live.</p>',
        '<button id="tmGeminiFullscreenTap" type="button" hidden disabled style="display:none;width:100%;margin-top:8px;padding:8px 10px;border:1px solid #74bedf;border-radius:8px;background:#1d5a73;color:#f5faff;font-weight:700">Tap for fullscreen</button>',
        '<p id="tmGeminiFullscreenState" class="tm-gemini-note" hidden role="status" aria-live="polite"></p>',
        '<div id="tmGeminiTranscript" class="tm-gemini-transcript" hidden aria-live="polite">',
          '<p id="tmGeminiUserText" hidden></p>',
          '<p id="tmGeminiReplyText" hidden></p>',
        '</div>',
        '<div id="tmGeminiGrounding" class="tm-gemini-transcript" hidden aria-live="polite"></div>',
      '</section>',
      '<div class="tm-wake-control" id="tmWakeControl" role="group" aria-label="Hands-free microphone">',
        '<div class="tm-wake-copy"><strong>Hands-free microphone</strong>',
          '<span id="tmWakeState" role="status" aria-live="polite">Off</span></div>',
        '<button id="tmWakeToggle" type="button" aria-pressed="false" aria-label="Turn hands-free microphone on">Mic Off</button>',
      '</div>',
      '<div class="tm-aura-setting" role="group" aria-label="Aura presentation mode">',
        '<div class="tm-aura-copy"><strong>Aura overlay</strong>',
          '<span>Full-screen voice</span></div>',
        '<label class="tm-aura-switch" for="tmAuraToggle">',
          '<input id="tmAuraToggle" type="checkbox" role="switch" checked aria-label="Use Aura overlay" />',
          '<span id="tmAuraToggleState">On</span></label>',
        '<button id="tmAuraPreview" type="button">Preview Aura</button>',
      '</div>',
      '<div class="tm-target tm-self-target" aria-label="Playback target">',
        '<span>Controls this browser tab only</span></div>',
      '<div class="tm-actions">',
        '<button type="button" data-tm="pause">Pause</button>',
        '<button type="button" data-tm="resume">Resume</button>',
        '<button type="button" data-tm="get_playback_state">Status</button>',
        '<button type="button" data-tm="request_fullscreen">Fullscreen</button>',
        '<button type="button" data-tm="exit_fullscreen">Exit fullscreen</button>',
      '</div>',
      '<details id="tmSettings" class="tm-settings"><summary>Settings</summary>',
      '<fieldset class="tm-wake-phrases" id="tmWakePhraseSet">',
        '<legend>Wake phrases</legend>',
        '<div class="tm-wake-options">',
          '<label><input type="checkbox" name="tmWakePhrase" value="hey_jarvis" checked>Hey Jarvis</label>',
          '<label><input type="checkbox" name="tmWakePhrase" value="alexa" checked>Alexa</label>',
          '<label><input type="checkbox" name="tmWakePhrase" value="hey_mycroft" checked>Hey Mycroft</label>',
          '<label><input type="checkbox" name="tmWakePhrase" value="hey_rhasspy" checked>Hey Rhasspy</label>',
        '</div>',
        '<span id="tmWakePhraseHelp" role="status" aria-live="polite">Any selected phrase can wake TeslaMon.</span>',
      '</fieldset>',
      '<div class="tm-stt-model" id="tmSttModelControl">',
        '<label for="tmSttModel"><strong>Transcription model</strong></label>',
        '<select id="tmSttModel" aria-describedby="tmSttModelHelp tmSttModelState">',
          '<option value="whisper-tiny.en">Whisper Tiny — Fast (43 MB)</option>',
          '<option value="whisper-base.en">Whisper Base — Quality (79 MB)</option>',
          '<option value="moonshine-tiny-streaming">Moonshine Tiny Streaming — WASM (experimental)</option>',
          '<option value="gemini-3.5-transcribe-live" id="tmSttModelGemini" hidden disabled>Gemini 3.5 Live Transcribe — Cloud (sends spoken commands to Google)</option>',
        '</select>',
        '<span id="tmSttModelHelp">Audio stays in this browser. Switching Moonshine reloads this page. Embedded website players need Whisper Tiny or Base; reopen the player after switching. Base uses more memory.</span>',
        '<span id="tmSttModelState" role="status" aria-live="polite"></span>',
      '</div>',
      '<label id="tmModelLabel" hidden><input id="tmModelOptIn" type="checkbox" />',
        'Use optional AI for unmatched phrases (separate API charges may apply)</label>',
      '</details>',
      '<p id="tmHelp">Codex handles video requests in this tab and Home Assistant lights. No remote tab selection,',
      ' device pairing, or separate Cloudflare login is required.</p>',
    '</section>'
  ].join('');
  document.body.append(pet);
  const geminiAction=document.createElement('section');
  geminiAction.id='tmGeminiAction';
  geminiAction.hidden=true;
  geminiAction.setAttribute('aria-label','Gemini action confirmation');
  geminiAction.innerHTML='<p id="tmGeminiActionText" role="status"></p><div><button id="tmGeminiActionCancel" type="button">Cancel</button><button id="tmGeminiActionConfirm" type="button">Confirm</button></div>';
  geminiAction.setAttribute('aria-describedby','tmGeminiActionText');
  document.body.append(geminiAction);
  const geminiActionText=geminiAction.querySelector('#tmGeminiActionText');
  const geminiActionCancel=geminiAction.querySelector('#tmGeminiActionCancel');
  const geminiActionConfirm=geminiAction.querySelector('#tmGeminiActionConfirm');
  let geminiActionPrompt=null;
  function renderGeminiAction(prompt){
    geminiActionPrompt=prompt;
    geminiAction.hidden=!prompt;
    geminiActionCancel.disabled=geminiActionConfirm.disabled=!prompt;
    if(!prompt){geminiActionText.textContent='';return;}
    const {label,command,brightnessPct,rgbColor,colorTempKelvin,entityCount}=prompt;
    const targetText=Number.isInteger(entityCount)&&entityCount>1?`${label} (${entityCount} lights)`:label;
    const brightnessSuffix=brightnessPct===null||brightnessPct===undefined?'':` at ${brightnessPct}% brightness`;
    if(command==='turn_off'){
      geminiActionText.textContent=`Turn off ${targetText}?`;
    }else if(command==='set_brightness'){
      geminiActionText.textContent=`Set ${targetText} to ${brightnessPct}% brightness?`;
    }else if(command==='set_color'&&Array.isArray(rgbColor)&&rgbColor.length===3){
      geminiActionText.textContent=`Set ${targetText} to RGB(${rgbColor.join(', ')})${brightnessSuffix}?`;
    }else if(command==='set_color_temp'&&Number.isInteger(colorTempKelvin)){
      geminiActionText.textContent=`Set ${targetText} to ${colorTempKelvin}K${brightnessSuffix}?`;
    }else if(Array.isArray(rgbColor)&&rgbColor.length===3){
      geminiActionText.textContent=`Turn on ${targetText} to RGB(${rgbColor.join(', ')})${brightnessSuffix}?`;
    }else if(Number.isInteger(colorTempKelvin)){
      geminiActionText.textContent=`Turn on ${targetText} at ${colorTempKelvin}K${brightnessSuffix}?`;
    }else{
      geminiActionText.textContent=brightnessPct===null?`Turn on ${targetText}?`:`Turn on ${targetText} at ${brightnessPct}% brightness?`;
    }
  }
  const geminiPlaybackConfirm=document.createElement('section');
  geminiPlaybackConfirm.id='tmGeminiPlaybackConfirm';
  geminiPlaybackConfirm.hidden=true;
  geminiPlaybackConfirm.setAttribute('aria-label','Private video search confirmation');
  geminiPlaybackConfirm.innerHTML='<p id="tmGeminiPlaybackConfirmText" role="status"></p><div><button id="tmGeminiPlaybackCancel" type="button">Cancel</button><button id="tmGeminiPlaybackApprove" type="button">Search video</button></div>';
  geminiPlaybackConfirm.setAttribute('aria-describedby','tmGeminiPlaybackConfirmText');
  document.body.append(geminiPlaybackConfirm);
  const geminiPlaybackConfirmText=geminiPlaybackConfirm.querySelector('#tmGeminiPlaybackConfirmText');
  const geminiPlaybackCancel=geminiPlaybackConfirm.querySelector('#tmGeminiPlaybackCancel');
  const geminiPlaybackApprove=geminiPlaybackConfirm.querySelector('#tmGeminiPlaybackApprove');
  let geminiPlaybackPrompt=null;
  let spokenPublicSearchConfirm=null;
  function renderGeminiPlaybackConfirm(prompt,meta){
    geminiPlaybackPrompt=prompt;
    geminiPlaybackConfirm.hidden=!prompt;
    geminiPlaybackCancel.disabled=geminiPlaybackApprove.disabled=!prompt;
    if(!prompt){
      geminiPlaybackConfirmText.textContent='';
      spokenPublicSearchConfirm?.clear?.('manual_resolved');
      return;
    }
    attachGeminiPlaybackConfirm();
    geminiPlaybackConfirmText.textContent=`Search videos for "${prompt.query}"? Sends only this query outside your private session. Say yes or no, or tap Search video.`;
    if(meta&&spokenPublicSearchConfirm){
      spokenPublicSearchConfirm.offer({
        sessionId:meta.sessionId,
        originTurnId:meta.originTurnId,
        accessExpiresAt:meta.accessExpiresAt,
        kind:'public_search_query',
        query:prompt.query,
      });
    }
  }
  const $=id=>pet.querySelector(id);
  const face=$('#tmFace'),handle=$('#tmHandle'),panel=$('#tmPanel'),
    disableButton=$('#tmDisable'),restoreButton=$('#tmRestore'),
    state=$('#tmState'),mic=$('#tmMic'),cloudSttNotice=$('#tmCloudSttNotice'),
    voiceModePicker=$('#tmVoiceMode'),voiceModeNote=$('#tmVoiceModeNote'),geminiStartButton=$('#tmGeminiStart'),
    geminiLiveSection=$('#tmGeminiLive'),geminiBadge=$('#tmGeminiBadge'),
    geminiModelSelect=$('#tmGeminiModel'),geminiThinkingSelect=$('#tmGeminiThinking'),
    geminiCapabilityNote=$('#tmGeminiCapabilityNote'),
    geminiParked=$('#tmGeminiParked'),geminiHandsFree=$('#tmGeminiHandsFree'),
    geminiSessionHelp=$('#tmGeminiSessionHelp'),
    geminiFullscreenLabel=$('#tmGeminiFullscreenLabel'),geminiFullscreen=$('#tmGeminiFullscreen'),
    geminiTalk=$('#tmGeminiTalk'),geminiStop=$('#tmGeminiStop'),
    geminiCloudNotice=$('#tmGeminiCloudNotice'),geminiState=$('#tmGeminiState'),
    geminiFullscreenTap=$('#tmGeminiFullscreenTap'),geminiFullscreenState=$('#tmGeminiFullscreenState'),
    geminiTranscript=$('#tmGeminiTranscript'),geminiUserText=$('#tmGeminiUserText'),
    geminiReplyText=$('#tmGeminiReplyText'),geminiGroundingBox=$('#tmGeminiGrounding'),
    wakeControl=$('#tmWakeControl'),wakeToggle=$('#tmWakeToggle'),wakeState=$('#tmWakeState'),
    wakePhraseSet=$('#tmWakePhraseSet'),wakePhraseHelp=$('#tmWakePhraseHelp'),
    auraToggle=$('#tmAuraToggle'),auraToggleState=$('#tmAuraToggleState'),auraPreview=$('#tmAuraPreview'),
    sttModelSelect=$('#tmSttModel'),sttModelGeminiOption=$('#tmSttModelGemini'),
    sttModelHelp=$('#tmSttModelHelp'),sttModelState=$('#tmSttModelState'),
    input=$('#tmText'),
    modelLabel=$('#tmModelLabel'),modelOptIn=$('#tmModelOptIn');
  const KEY='ytStreamerTeslaMonPetPositionV1';
  const PAW_KEY='ytStreamerTeslaMonPawPositionV1';
  const DISABLED_KEY='ytStreamerTeslaMonDisabledV1';
  const AURA_KEY='ytStreamerTeslaMonAuraEnabledV1';
  const VOICE_MODE_KEY='ytStreamerTeslaMonVoiceMode';
  let voiceMode='local',cloudWakeStatus='',cloudWakePhase='off',cloudWake=null,aura=null,handsFree=null;
  let switchingVoiceMode=false;
  let geminiCommandSttAvailable=false,geminiCommandSttBrowserSupported=false;
  try{const saved=localStorage.getItem(VOICE_MODE_KEY);if(['off','local','gemini'].includes(saved))voiceMode=saved;}catch{}
  let auraEnabled=true,userDisabled=false,startupAuraPending=false;
  let startupAuraEntry=null;
  let activeAuraEntry=null,voiceAuraEntry=null,auraRetryEntry=null,urlAuraEntry=null,urlAuraDismissed=false,
    playbackTimer=null,wakePauseGuard=false;
  let voiceOwner=0,pendingVoice=null,modelGeneration=0;
  let activePlannerVoice=false,activeIssueVoice=false;
  let manualCapture=null,geminiManualCapture=null;
  let geminiLiveEnabled=false,geminiLiveBrowserSupported=false,geminiLiveClient=null,geminiLiveBinding=null;
  let geminiCapabilities=normalizeGeminiLiveCapabilities();
  let geminiFullscreenRouter=null,geminiFullscreenFallback=null,geminiFullscreenFallbackTimer=null;
  let geminiUserTranscript='',geminiReplyTranscript='',geminiGrounding=null,geminiCommandPrompt='';
  let geminiHandsFreePending=false,geminiStartedHandsFreeMic=false,geminiWakeHandoffPending=false,lastGeminiState='idle';
  const ordinaryBrowserHint=typeof detectOrdinaryBrowserHint==='function'
    ?detectOrdinaryBrowserHint({navigatorObj:navigator,windowObj:window})
    :Object.freeze({isOrdinaryBrowser:false,classification:'unknown'});
  const ordinaryConversationSeam=typeof ORDINARY_BROWSER_CONVERSATION_SEAM==='object'&&ORDINARY_BROWSER_CONVERSATION_SEAM
    ?ORDINARY_BROWSER_CONVERSATION_SEAM
    :Object.freeze({implemented:false,standbyLabel:'Local Standby',requiresDistinctServerScope:true,privateToolsAllowed:false});
  let ordinaryLocalStandby=false,ordinaryAutostartStopped=false,ordinaryAutostartPending=false,ordinaryAutostartEpoch=0,ordinaryStandbyNotice='';
  const GEMINI_BADGE_LABELS={idle:'Idle',connecting:'Connecting',ready:'Ready',listening:'Cloud Listening',responding:'Responding',error:'Error'};
  function clearGeminiFullscreenNotice(){
    if(!geminiFullscreenState)return;
    geminiFullscreenState.textContent='';
    geminiFullscreenState.hidden=true;
    delete geminiFullscreenState.dataset.kind;
  }
  function showGeminiFullscreenNotice(message,kind='info'){
    if(!geminiFullscreenState)return;
    if(!message){clearGeminiFullscreenNotice();return;}
    geminiFullscreenState.textContent=message;
    geminiFullscreenState.dataset.kind=kind;
    geminiFullscreenState.hidden=false;
  }
  function syncGeminiFullscreenFallbackUI(fallback){
    if(geminiFullscreenFallbackTimer!==null){
      clearTimeout(geminiFullscreenFallbackTimer);
      geminiFullscreenFallbackTimer=null;
    }
    geminiFullscreenFallback=fallback&&typeof fallback==='object'&&typeof fallback.token==='string'?fallback:null;
    if(!geminiFullscreenTap)return;
    if(geminiFullscreenFallback){
      geminiFullscreenTap.textContent=geminiFullscreenFallback.label||'Tap for fullscreen';
      geminiFullscreenTap.dataset.token=geminiFullscreenFallback.token;
      geminiFullscreenTap.disabled=false;
      geminiFullscreenTap.hidden=false;
      geminiFullscreenTap.style.display='';
      if(!userDisabled&&!document.hidden&&(pet.hidden||!opened)){
        pet.hidden=false;
        opened=true;
        panel.hidden=false;
        face.setAttribute('aria-expanded','true');
        alignPanel();
      }
      const remainingMs=Number(geminiFullscreenFallback.expiresAt)-Date.now();
      if(Number.isFinite(remainingMs)&&remainingMs>0){
        geminiFullscreenFallbackTimer=setTimeout(()=>{
          geminiFullscreenFallbackTimer=null;
          if(!geminiFullscreenRouter?.getPendingFallback?.()){
            syncGeminiFullscreenFallbackUI(null);
          }
        },Math.max(50,Math.min(remainingMs+50,60_000)));
      }
    }else{
      geminiFullscreenTap.hidden=true;
      geminiFullscreenTap.style.display='none';
      geminiFullscreenTap.disabled=true;
      delete geminiFullscreenTap.dataset.token;
      geminiFullscreenTap.textContent='Tap for fullscreen';
    }
  }
  function clearGeminiGrounding(){
    geminiGrounding=null;
    if(geminiGroundingBox){
      geminiGroundingBox.textContent='';
      geminiGroundingBox.hidden=true;
    }
  }
  function renderGeminiGrounding(payload){
    if(!geminiGroundingBox)return;
    const merged={
      queries:[...(geminiGrounding?.queries||[]),...(Array.isArray(payload?.queries)?payload.queries:[])],
      sources:[...(geminiGrounding?.sources||[]),...(Array.isArray(payload?.sources)?payload.sources:[])],
    };
    geminiGrounding=merged;
    if(typeof renderGeminiGroundingList==='function'){
      renderGeminiGroundingList(geminiGroundingBox,merged,{documentObj:document});
    }
  }
  function clearGeminiTranscript(){
    geminiUserTranscript='';geminiReplyTranscript='';
    geminiUserText.textContent='';geminiUserText.hidden=true;
    geminiReplyText.textContent='';geminiReplyText.hidden=true;
    geminiTranscript.hidden=true;
    clearGeminiGrounding();
  }
  function renderGeminiTranscript(){
    geminiUserText.textContent=geminiUserTranscript?('You: '+geminiUserTranscript):'';
    geminiUserText.hidden=!geminiUserTranscript;
    geminiReplyText.textContent=geminiReplyTranscript?('Gemini: '+geminiReplyTranscript):'';
    geminiReplyText.hidden=!geminiReplyTranscript;
    geminiTranscript.hidden=!geminiUserTranscript&&!geminiReplyTranscript;
  }
  function isGeminiLiveActive(){
    if(!geminiLiveClient)return false;
    const phase=geminiLiveClient.state;
    return Boolean(geminiLiveClient.holding||geminiLiveClient.playing||
      geminiLiveClient.handsFreeActive||geminiLiveClient.sessionMode==='handsfree'||
      geminiWakeHandoffPending||
      phase==='connecting'||phase==='listening'||phase==='responding');
  }
  function isGeminiLiveWakeInhibited(){
    return Boolean(geminiLiveClient?.isWakeInhibited?.());
  }
  function isLegacyVoiceCommandActive(){
    const wakePhase=handsFree?.state;
    const legacyWakeBusy=(wakePhase==='preparing'&&!geminiWakeHandoffPending)||
      ['starting','recording','processing'].includes(wakePhase);
    return captureActive||Boolean(commandPreview?.active?.capturePending)||
      Boolean(activeTranscript)||Boolean(pendingVoice)||
      activePlannerVoice||activeIssueVoice||Boolean(handsFree?.suspended)||
      legacyWakeBusy;
  }
  function syncLegacyMicDisabled(){
    if(speechMode==='local'){
      mic.disabled=voiceMode!=='local'||!voiceAvailable||
        ['starting','preparing','recording','processing','handed_off'].includes(handsFree?.state)||
        isGeminiLiveActive();
    }
  }
  function syncGeminiLiveUI(snapshot){
    const current=snapshot||{
      state:geminiLiveClient?.state||'idle',
      detail:geminiLiveClient?.detail||'',
      playbackRetry:geminiLiveClient?.playbackRetry||'',
      privateToolRetry:geminiLiveClient?.privateToolRetry||'',
      playbackFeedback:geminiLiveClient?.playbackFeedback||'',
      connected:Boolean(geminiLiveClient?.connected),
      parkedAcknowledged:Boolean(geminiLiveClient?.parkedAcknowledged),
      holding:Boolean(geminiLiveClient?.holding),
      playing:Boolean(geminiLiveClient?.playing),
      mode:geminiLiveClient?.mode||'ptt',
      sessionMode:geminiLiveClient?.sessionMode||null,
      handsFreeActive:Boolean(geminiLiveClient?.handsFreeActive),
      sessionChoice:geminiLiveClient?.sessionChoice||'conversation',
      activeGoogleSearch:Boolean(geminiLiveClient?.activeGoogleSearch),
      activePrivateTools:Boolean(geminiLiveClient?.activePrivateTools),
    };
    const phase=current.state||'idle';
    renderGeminiSettings();
    const handsFreeSession=Boolean(current.handsFreeActive||current.sessionMode==='handsfree');
    const wakeSupported=Boolean(window.AudioWorkletNode&&
      (window.AudioContext||window.webkitAudioContext)&&navigator.mediaDevices?.getUserMedia);
    const localStandbyActive=Boolean(ordinaryLocalStandby&&voiceMode==='gemini'&&!current.parkedAcknowledged&&!current.connected&&handsFree?.enabled);
    geminiLiveSection.dataset.mode=current.mode||'ptt';
    geminiLiveSection.dataset.sessionMode=current.sessionMode||'';
    geminiLiveSection.dataset.cloudListening=String(phase==='listening');
    geminiLiveSection.dataset.localStandby=String(localStandbyActive);
    geminiBadge.dataset.state=localStandbyActive?'local_standby':phase;
    geminiBadge.textContent=localStandbyActive?ordinaryConversationSeam.standbyLabel:cloudWakePhase==='listening'?'Cloud Wake · Mic On':phase==='listening'&&handsFreeSession
      ?'Cloud Listening · Hands-Free'
      :phase==='idle'&&current.mode==='handsfree'&&current.parkedAcknowledged
        ?'Hands-Free Armed'
        :(GEMINI_BADGE_LABELS[phase]||'Idle');
    geminiState.dataset.kind=phase==='error'||current.playbackRetry||current.privateToolRetry?'warn':(phase==='listening'||phase==='responding'||phase==='ready')?'ok':'info';
    if(geminiSessionHelp){
      const choice=current.sessionChoice||(geminiCapabilities.privateToolsAvailable?'private'
        :geminiCapabilities.googleSearchAvailable?'search':'conversation');
      geminiSessionHelp.hidden=!geminiLiveEnabled;
      geminiSessionHelp.textContent=!geminiLiveEnabled?''
        :choice==='private'?'Private tools enabled for this account. Public Google Search is off; video lookup asks first.'
        :choice==='search'?'Public Google Search enabled for this session. Private tools are off.'
        :'Conversation only. Private tools and public Google Search are off.';
    }
    if(geminiFullscreenLabel&&geminiFullscreen){
      const fullscreenLocationAllowed=typeof isAllowedGeminiFullscreenLocation==='function'&&
        isAllowedGeminiFullscreenLocation(location);
      const fullscreenAdapterReady=Boolean(
        globalThis.YTStreamerMediaAgent&&
        typeof globalThis.YTStreamerMediaAgent.execute==='function'&&
        typeof globalThis.YTStreamerMediaAgent.get_player_state==='function'&&
        globalThis.YTStreamerTeslaMonFullscreen&&
        typeof globalThis.YTStreamerTeslaMonFullscreen.enter==='function'&&
        typeof globalThis.YTStreamerTeslaMonFullscreen.exit==='function'&&
        typeof globalThis.YTStreamerTeslaMonFullscreen.kind==='function'
      );
      const fullscreenAvailable=Boolean(
        geminiLiveEnabled&&geminiLiveBrowserSupported&&localPlayer.ready&&geminiCapabilities.fullscreenEnabled&&
        fullscreenLocationAllowed&&fullscreenAdapterReady&&geminiFullscreenRouter
      );
      geminiFullscreenLabel.hidden=!fullscreenAvailable;
      geminiFullscreen.disabled=!fullscreenAvailable||!current.parkedAcknowledged||userDisabled||document.hidden;
      if(!fullscreenAvailable||!current.parkedAcknowledged||userDisabled||document.hidden){
        if(geminiFullscreen.checked)geminiFullscreen.checked=false;
        geminiFullscreenRouter?.setOptIn?.(false);
        syncGeminiFullscreenFallbackUI(null);
      }else{
        geminiFullscreen.checked=Boolean(geminiFullscreenRouter.optIn);
      }
    }
    if(geminiHandsFree){
      const canArmHandsFree=geminiLiveEnabled&&geminiLiveBrowserSupported&&wakeSupported&&
        current.parkedAcknowledged&&!userDisabled&&!document.hidden;
      geminiHandsFree.disabled=!canArmHandsFree||geminiHandsFreePending;
      if(!geminiHandsFreePending)geminiHandsFree.checked=Boolean(current.parkedAcknowledged&&current.mode==='handsfree');
    }
    const cloudActive=Boolean(current.connected||current.handsFreeActive||
      phase==='connecting'||phase==='listening'||phase==='responding');
    if(geminiCloudNotice){
      if(cloudActive){
        const toolSuffix=current.activeGoogleSearch?' · Public Google Search':current.activePrivateTools?' · Private tools':'';
        const modeLabel=handsFreeSession?'Hands-free Gemini Live':'Gemini Live';
        geminiCloudNotice.textContent=phase==='listening'
          ?`Cloud listening active (${modeLabel}) · sending microphone audio to Google${toolSuffix}.`
          :phase==='connecting'
            ?`Starting temporary ${modeLabel} cloud session…`
            :phase==='responding'
              ?`${modeLabel} cloud session active · receiving reply${toolSuffix}.`
              :handsFreeSession
                ?`Temporary ${modeLabel} cloud session open · waiting for follow-up${toolSuffix}.`
                :`${modeLabel} cloud session open · tap Stop to close${toolSuffix}.`;
        geminiCloudNotice.hidden=false;
      }else{
        geminiCloudNotice.textContent='';
        geminiCloudNotice.hidden=true;
      }
    }
    if(!geminiLiveBrowserSupported&&geminiLiveEnabled){
      renderVoiceMode();
      geminiState.textContent='Gemini Live requires microphone, Web Audio, and WebSocket support.';
      geminiTalk.disabled=true;
      geminiStop.disabled=true;
      return;
    }
    const legacyBusy=isLegacyVoiceCommandActive();
    geminiState.textContent=(phase==='error'&&current.detail)||current.playbackRetry||current.privateToolRetry||current.playbackFeedback||
      (localStandbyActive?(ordinaryStandbyNotice||'Local standby · listening locally for wake phrase (no cloud audio). Tap Disconnect to stop.'):'')||
      cloudWakeStatus||geminiCommandPrompt|| (geminiHandsFreePending
      ?'Requesting microphone permission for Gemini cloud wake…'
      :(current.detail||(current.parkedAcknowledged
        ?(current.mode==='handsfree'
          ?'Parked hands-free armed · say Hey Gemini or Hey Mycroft.'
          :'Parked confirmed · hold to talk with Gemini Live.')
        :'Tap Start Gemini (parked) to arm the microphone.')));
    geminiTalk.disabled=!geminiLiveEnabled||!geminiLiveBrowserSupported||!current.parkedAcknowledged||
      legacyBusy||current.handsFreeActive||geminiWakeHandoffPending||phase==='connecting'||phase==='responding';
    geminiTalk.textContent=current.holding
      ?'Listening… release to send'
      :(handsFreeSession&&phase==='listening')
        ?'Cloud listening (hands-free)…'
        :phase==='connecting'
          ?'Connecting…'
          :phase==='responding'
            ?'Responding…'
            :'Hold to talk (Gemini Live)';
    const browserConvActive=Boolean(current.browserConversationReady&&!current.parkedAcknowledged);
    geminiStop.textContent=(localStandbyActive||browserConvActive)?'Disconnect':'Stop';
    geminiStop.disabled=!(localStandbyActive||browserConvActive||current.connected||current.handsFreeActive||current.mode==='handsfree'||
      geminiHandsFreePending||geminiWakeHandoffPending||
      phase==='connecting'||phase==='listening'||phase==='responding'||current.playing||cloudWake?.active);
    renderVoiceMode();
  }
  const GEMINI_MODEL_LABELS={
    'models/gemini-3.8-live':'Gemini 3.8 Live',
    'models/gemini-4-live':'Gemini 4 Live',
  };
  const GEMINI_THINKING_LABELS={off:'Off',low:'Low',medium:'Medium',high:'High'};
  function renderGeminiSettings(){
    if(!geminiModelSelect||!geminiThinkingSelect)return;
    const advertised=geminiLiveClient?.supportedModels||[];
    const models=advertised.length?advertised:[GEMINI_LIVE_MODEL_3_8];
    const levels=geminiLiveClient?.supportedThinkingLevels||[];
    const fill=(select,values,labels,selected)=>{
      const key=values.join('|');
      if(select.dataset.optionsKey!==key){
        select.replaceChildren(...values.map(value=>{
          const option=document.createElement('option');option.value=value;option.textContent=labels[value]||value;return option;
        }));
        select.dataset.optionsKey=key;
      }
      if(values.includes(selected))select.value=selected;
    };
    fill(geminiModelSelect,models,GEMINI_MODEL_LABELS,geminiLiveClient?.model);
    fill(geminiThinkingSelect,levels,GEMINI_THINKING_LABELS,geminiLiveClient?.thinkingLevel);
    const thinkingAvailable=geminiLiveClient?.model===GEMINI_LIVE_MODEL_4&&levels.length>0;
    geminiModelSelect.disabled=!geminiLiveEnabled||models.length<2;
    geminiThinkingSelect.disabled=!geminiLiveEnabled||!thinkingAvailable||levels.length<2;
    geminiThinkingSelect.closest('label').hidden=!thinkingAvailable;
    if(geminiCapabilityNote){
      const unavailable=!geminiLiveEnabled;
      geminiCapabilityNote.hidden=!unavailable;
      geminiCapabilityNote.textContent=unavailable?'Gemini Live settings are unavailable on this server.':'';
    }
  }
  geminiModelSelect?.addEventListener('change',()=>{
    if(geminiLiveClient?.setModel?.(geminiModelSelect.value))renderGeminiSettings();
  });
  geminiThinkingSelect?.addEventListener('change',()=>{
    if(geminiLiveClient?.setThinkingLevel?.(geminiThinkingSelect.value))renderGeminiSettings();
  });
  function isPrivateGeminiSession(){
    return geminiLiveClient?.activePrivateTools===true||
      (voiceMode==='gemini'&&Boolean(geminiLiveClient?.connected||geminiLiveClient?.parkedAcknowledged)&&
        geminiLiveClient?.sessionChoice==='private');
  }
  function isCurrentGeminiPlaybackSession({sessionId,accessExpiresAt}){
    return Boolean(voiceMode==='gemini'&&geminiLiveEnabled&&geminiLiveBrowserSupported&&
      !userDisabled&&!document.hidden&&localPlayer.ready&&isAllowedGeminiFullscreenLocation(location)&&
      geminiParked.checked&&geminiLiveClient?.connected&&geminiLiveClient.parkedAcknowledged&&
      geminiLiveClient.sessionId===sessionId&&geminiLiveClient.accessExpiresAt===accessExpiresAt&&
      Date.now()<accessExpiresAt);
  }
  const routeGeminiOwnerTurn=createGeminiOwnerPlaybackRouter({
    isCurrentSession:isCurrentGeminiPlaybackSession,
    isPlaybackEnabled:()=>geminiCapabilities.playbackEnabled&&geminiLiveClient?.activePlayback===true,
    isPrivateSession:isPrivateGeminiSession,
    isHidden:()=>Boolean(document.hidden),
    timers:window,
    onPrivateQueryChange:renderGeminiPlaybackConfirm,
    routePreview:beginGeminiPlaybackPreview,
    routeChooserVoice:turn=>{
      const attempt=commandPreview.active;
      if(!attempt)return false;
      if(matchGeminiVideoChooserDismissIntent(turn.text)){
        return dismissGeminiVideoChoices(attempt);
      }
      const ordinal=matchGeminiVideoChooserOrdinalIntent(turn.text);
      if(ordinal!==null){
        return selectGeminiVideoChoiceByOrdinal(attempt,ordinal,turn);
      }
      return false;
    },
    routePlaybackControl:turn=>{
      const control=matchGeminiVideoPlaybackControlIntent(turn.text);
      if(!control)return false;
      if(!geminiCapabilities.playbackEnabled||geminiLiveClient?.activePlayback!==true)return false;
      if(commandPreview.active?.geminiSessionCurrent&&commandPreview.active.geminiTurnId!==turn.turnId){
        commandPreview.cancel();
      }
      const agent=globalThis.YTStreamerMediaAgent;
      if(typeof agent?.execute!=='function'||typeof agent?.get_player_state!=='function')return false;
      const live=playerState();
      const mediaId=typeof live?.media_id==='string'?live.media_id:'';
      const phase=live?.playback_phase;
      if(!mediaId)return false;
      if(control.action==='pause'&&!['playing','buffering'].includes(phase))return false;
      if(control.action==='resume'&&phase!=='paused')return false;
      if(control.action==='seek_relative'&&!['playing','paused','buffering'].includes(phase))return false;
      void agent.execute(control.action,control.args,{expectedPlaybackRevision:playbackRevision()});
      return true;
    },
    routeFullscreen:turn=>{
      if(commandPreview.active?.geminiSessionCurrent&&commandPreview.active.geminiTurnId!==turn.turnId){
        commandPreview.cancel();
      }
      if(!geminiCapabilities.fullscreenEnabled||geminiLiveClient?.activeFullscreen!==true)return;
      if((turn.privateTools===true||isPrivateGeminiSession())&&!matchExplicitFullscreenIntent(turn.text).matched){
        geminiFullscreenRouter?.dismissFallback();
        return;
      }
      void geminiFullscreenRouter?.handleOwnerTurnComplete(turn);
    },
  });
  spokenPublicSearchConfirm=typeof createSpokenPublicSearchConfirmationController==='function'
    ?createSpokenPublicSearchConfirmationController({
      isCurrentSession:isCurrentGeminiPlaybackSession,
      isHidden:()=>Boolean(document.hidden),
      timers:window,
      onConfirm:confirmation=>{
        const prompt=geminiPlaybackPrompt;
        if(!prompt||prompt.query!==confirmation.query)return;
        routeGeminiOwnerTurn.confirmPrivateQueryBySpokenTurn?.({
          prompt,
          sessionId:confirmation.sessionId,
          originTurnId:confirmation.originTurnId,
          confirmTurnId:confirmation.confirmTurnId,
        });
      },
      onCancel:()=>{
        if(routeGeminiOwnerTurn.getPendingPrivateQuery()){
          routeGeminiOwnerTurn.clearPendingPrivateQuery();
        }
      },
    })
    :null;
  function handleGeminiOwnerTurn(turn){
    if(spokenPublicSearchConfirm?.getPending?.()){
      const res=spokenPublicSearchConfirm.handleSpokenTurn({
        ...turn,
        hasUserAudio:turn?.hasUserAudio===true,
      });
      if(res?.handled&&res.reason!=='origin_turn_cannot_self_confirm'&&res.reason!=='model_echo_or_unverified_audio'){
        return false;
      }
    }
    return routeGeminiOwnerTurn(turn);
  }
  if(typeof createTeslaMonGeminiLiveClient==='function'){
    if(typeof createTeslaMonGeminiFullscreenRouter==='function'){
      geminiFullscreenRouter=createTeslaMonGeminiFullscreenRouter({
        locationObj:location,
        documentObj:document,
        isVisible:()=>!userDisabled&&!document.hidden,
        isParked:()=>Boolean(geminiParked?.checked&&geminiLiveClient?.parkedAcknowledged),
        isSignedIn:()=>Boolean(geminiLiveEnabled&&geminiLiveBrowserSupported&&localPlayer.ready&&!userDisabled),
        isSessionActive:sessionId=>Boolean(
          geminiLiveClient&&
          geminiLiveClient.connected&&
          geminiLiveClient.activeFullscreen===true&&
          geminiLiveClient.parkedAcknowledged&&
          typeof geminiLiveClient.sessionId==='string'&&
          geminiLiveClient.sessionId===sessionId
        ),
        getAdapter:()=>globalThis.YTStreamerMediaAgent,
        getFullscreenControl:()=>globalThis.YTStreamerTeslaMonFullscreen,
        requireFullscreenControl:true,
        getUserActivation:()=>navigator.userActivation||null,
        onFallbackChange:fallback=>{
          syncGeminiFullscreenFallbackUI(fallback);
          if(aura)renderVoiceMode();
        },
        onResult:result=>{
          const msg=formatGeminiFullscreenMessage(result);
          if(msg){
            const kind=(result?.status==='observed'&&result?.confirmed)?'ok'
              :(result?.status==='needs_user_gesture'?'info':'warn');
            showGeminiFullscreenNotice(msg,kind);
          }
        },
      });
    }
    geminiLiveClient=createTeslaMonGeminiLiveClient({
      documentObj:document,
      canStart:()=>voiceMode==='gemini'&&!userDisabled&&!document.hidden&&!isLegacyVoiceCommandActive(),
      onState:snapshot=>{
        const prevState=lastGeminiState;
        lastGeminiState=snapshot.state||'idle';
        if(snapshot.state==='listening'&&prevState!=='listening'){
          geminiCommandPrompt='';
          clearGeminiTranscript();
        }
        if(!snapshot.connected){
          geminiCommandPrompt='';
          spokenPublicSearchConfirm?.clear?.('disconnected');
          routeGeminiOwnerTurn.clearPendingPrivateQuery?.();
          if(commandPreview.active?.geminiSessionCurrent)commandPreview.cancel();
          geminiFullscreenRouter?.revoke?.('session_ended');
          syncGeminiFullscreenFallbackUI(null);
        }
        syncGeminiLiveUI(snapshot);
      },
      onTranscript:({role,text})=>{
        if(role==='user')geminiUserTranscript=(geminiUserTranscript?(geminiUserTranscript+' '):'')+text;
        else if(role==='assistant')geminiReplyTranscript=(geminiReplyTranscript?(geminiReplyTranscript+' '):'')+text;
        geminiUserTranscript=geminiUserTranscript.slice(-400);
        geminiReplyTranscript=geminiReplyTranscript.slice(-600);
        renderGeminiTranscript();
      },
      onPlaybackToolRequest:request=>routeGeminiOwnerTurn.handlePlaybackToolRequest(request),
      onOwnerTurnComplete:handleGeminiOwnerTurn,
      // Allow hands-free follow-up listening when spoken yes/no confirmation is armed;
      // still defer while a video preview countdown is active or when spoken confirm is unavailable.
      shouldDeferHandsFreeFollowup:()=>Boolean(
        (routeGeminiOwnerTurn.getPendingPrivateQuery()&&!spokenPublicSearchConfirm?.getPending?.())||
        commandPreview.active?.geminiSessionCurrent
      ),
      onTurnInvalidated:({reason})=>{
        const keepForSpokenConfirm=reason==='turn_started'&&Boolean(spokenPublicSearchConfirm?.getPending?.());
        if(!keepForSpokenConfirm){
          spokenPublicSearchConfirm?.clear?.(reason||'turn_invalidated');
          routeGeminiOwnerTurn.clearPendingPrivateQuery();
        }
        if(reason!=='turn_started'){
          if(commandPreview.active?.geminiSessionCurrent)commandPreview.cancel();
          if(geminiCommandPrompt){
            geminiCommandPrompt='';
            syncGeminiLiveUI();
          }
        }
      },
      onActionConfirmation:renderGeminiAction,
      onGrounding:grounding=>{
        renderGeminiGrounding(grounding);
      },
    });
    if(geminiTalk&&typeof bindTeslaMonCaptureButton==='function'){
      geminiLiveBinding=bindTeslaMonCaptureButton({
        button:geminiTalk,
        capture:{start:event=>startDirectGemini(false,event),release:()=>geminiLiveClient.release(),cancel:()=>geminiLiveClient.cancel(),
          targetChanged:()=>geminiLiveClient.targetChanged(),dispose:()=>geminiLiveClient.dispose()},
        document,
        window,
        onError:error=>{
          geminiState.dataset.kind='warn';
          geminiState.textContent=error?.message||'Gemini Live could not start.';
        },
      });
    }
    geminiStartButton?.addEventListener('click',startParkedGemini);
    geminiActionCancel.addEventListener('click',event=>{
      geminiLiveClient.answerActionConfirmation?.('cancel',geminiActionPrompt,event);
    });
    geminiActionConfirm.addEventListener('click',event=>{
      geminiLiveClient.answerActionConfirmation?.('confirm',geminiActionPrompt,event);
    });
    geminiPlaybackCancel.addEventListener('click',event=>{
      routeGeminiOwnerTurn.cancelPrivateQuery?.(geminiPlaybackPrompt,event);
    });
    geminiPlaybackApprove.addEventListener('click',event=>{
      routeGeminiOwnerTurn.confirmPrivateQuery?.(geminiPlaybackPrompt,event);
    });
    geminiFullscreenTap?.addEventListener('click',event=>{
      const token=geminiFullscreenTap.dataset.token||geminiFullscreenFallback?.token||'';
      if(!token||!geminiFullscreenRouter)return;
      // Invoke synchronously inside this trusted click handler to preserve transient user activation.
      void geminiFullscreenRouter.triggerFallback(token,event);
    });
    geminiStop.addEventListener('click',()=>{
      const wasLocalStandby=ordinaryLocalStandby;
      ordinaryAutostartStopped=true;
      stopGeminiLive({
        resetParked:true,resetMode:true,
        reason:wasLocalStandby?'Disconnected. Microphone off.':'Microphone off.',
        disableStartedMic:true,
      });
    });
    document.addEventListener('visibilitychange',()=>{
      if(document.hidden){
        spokenPublicSearchConfirm?.clear?.('hidden');
        routeGeminiOwnerTurn.clearPendingPrivateQuery?.();
        geminiFullscreenRouter?.revoke?.('document_hidden');
        syncGeminiFullscreenFallbackUI(null);
      }
      if(document.hidden&&geminiLiveClient&&(
        geminiLiveClient.connected||geminiLiveClient.holding||geminiLiveClient.playing||
        geminiLiveClient.browserConversationReady||
        geminiLiveClient.handsFreeActive||geminiLiveClient.mode==='handsfree'||
        geminiHandsFree?.checked||geminiHandsFreePending||geminiWakeHandoffPending||
        geminiLiveClient.state==='connecting'||geminiLiveClient.state==='responding'))
        stopGeminiLive({resetParked:true,resetMode:true});
      if(document.hidden&&cloudWake?.active)stopGeminiLive({resetParked:true,resetMode:true});
    });
    window.addEventListener('pagehide',()=>{
      routeGeminiOwnerTurn.clearPendingPrivateQuery?.();
      geminiFullscreenRouter?.revoke?.('pagehide');
      geminiFullscreenRouter?.setOptIn?.(false);
      syncGeminiFullscreenFallbackUI(null);
      stopGeminiLive({resetParked:true,resetMode:true});
    });
  }
  function stopGeminiLive({resetParked=false,resetMode=false,reason='',disableStartedMic=false}={}){
    geminiWakeHandoffPending=false;
    geminiHandsFreePending=false;
    spokenPublicSearchConfirm?.clear?.('disconnected');
    ordinaryAutostartEpoch++;
    ordinaryAutostartPending=false;
    ordinaryLocalStandby=false;
    ordinaryStandbyNotice='';
    if(cloudWake?.active)cloudWake.stop();
    if(resetParked){cloudWakeStatus=reason;cloudWakePhase='off';}
    clearGeminiTranscript();
    routeGeminiOwnerTurn.clearPendingPrivateQuery?.();
    geminiFullscreenRouter?.revoke?.('session_ended');
    syncGeminiFullscreenFallbackUI(null);
    if(resetParked&&geminiParked)geminiParked.checked=false;
    if((resetParked||resetMode)&&geminiHandsFree)geminiHandsFree.checked=false;
    if(resetParked){
      if(geminiFullscreen)geminiFullscreen.checked=false;
      geminiFullscreenRouter?.setOptIn?.(false);
      clearGeminiFullscreenNotice();
    }
    const shouldDisableMic=disableStartedMic&&geminiStartedHandsFreeMic;
    if(resetParked||resetMode||disableStartedMic)geminiStartedHandsFreeMic=false;
    if(geminiLiveClient){
      if(resetParked){
        geminiLiveClient.setBrowserConversationReady?.(false);
        geminiLiveClient.setParkedAcknowledged(false);
      }else if(resetMode||reason)geminiLiveClient.stop({resetMode:Boolean(resetMode),reason});
      else geminiLiveClient.stop();
    }
    if(shouldDisableMic&&handsFree?.enabled){
      handsFree.disable();
    }
    if(geminiLiveEnabled)syncGeminiLiveUI();
  }
  const voiceDock=document.createElement('button');
  voiceDock.type='button';voiceDock.className='tm-fullscreen-talk';voiceDock.textContent='Voice';
  voiceDock.hidden=true;document.body.append(voiceDock);
  voiceDock.addEventListener('click',()=>{
    if(fullscreenActive()&&!userDisabled)
      openAura({phase:'standby',message:'Choose a voice mode or tap Talk.',fromWake:true});
  });
  const auraHoldHint='Tap Talk or hold the screen · double-tap to dismiss';
  try{auraEnabled=localStorage.getItem(AURA_KEY)!=='0';}catch{}
  try{userDisabled=localStorage.getItem(DISABLED_KEY)==='1';}catch{}
  startupAuraPending=auraEnabled&&!userDisabled&&!urlVideoCommand&&!urlDeviceCommand;
  aura=createTeslaMonAura({
    onHoldStart:({entry,event})=>startAuraHold(entry,event),
    onHoldEnd:({entry})=>releaseAuraHold(entry),
    onHoldCancel:({entry})=>{
      if(voiceMode==='gemini')geminiLiveClient?.cancel();
      else if(commandPreview.active?.entry===entry)commandPreview.cancel();
    },
    onTapStart:({entry,event})=>voiceMode==='gemini'?startDirectGemini(true,event):startCommandCapture(entry,{oneShot:true}),
    onVoiceMode:setVoiceMode,
    onFullscreenTap:event=>{
      const token=geminiFullscreenFallback?.token;
      if(token)void geminiFullscreenRouter?.triggerFallback(token,event);
    },
    onMicAction:event=>{
      if(voiceMode==='gemini'){
        if((ordinaryLocalStandby||geminiLiveClient?.browserConversationReady)&&!geminiLiveClient?.parkedAcknowledged){
          disconnectOrdinaryLocalStandby({userStopped:true});
        }else if(geminiLiveClient?.parkedAcknowledged){
          stopGeminiLive({resetParked:true,resetMode:true,reason:'Microphone off.'});
        }else startParkedGemini(event);
      }else if(voiceMode==='local')wakeToggle.click();
    },
    onDismiss:(entry,reason)=>{
      if(geminiPlaybackPrompt)routeGeminiOwnerTurn.clearPendingPrivateQuery();
      attachGeminiPlaybackConfirm();
      if(commandPreview.active?.entry===entry)commandPreview.cancel();
      if(startupAuraEntry===entry)startupAuraEntry=null;
      if(urlAuraEntry===entry){urlAuraEntry=null;urlAuraDismissed=true;}
      if(activeAuraEntry===entry){activeAuraEntry=null;voiceAuraEntry=null;auraRetryEntry=null;}
      if(playbackTimer!==null){clearTimeout(playbackTimer);playbackTimer=null;}
      if(!userDisabled&&!fullscreenActive()){
        pet.hidden=false;
        if(reason==='keyboard')try{face.focus({preventScroll:true});}catch{}
      }
    },
  });
  function renderVoiceMode(){
    if(voiceModePicker)voiceModePicker.value=voiceMode;
    const parked=Boolean(geminiLiveClient?.parkedAcknowledged);
    const localStandby=Boolean(ordinaryLocalStandby&&!parked&&handsFree?.enabled);
    const cloudReady=Boolean(geminiLiveEnabled&&geminiLiveBrowserSupported&&geminiCommandSttAvailable);
    const note=voiceMode==='off'?'Voice Off. Typed commands still work.'
      :voiceMode==='local'?(localStandby?'Local standby · listening locally for wake phrase (no cloud audio). Tap Disconnect to stop.':'Local: audio stays in this browser. Tap Talk or turn wake listening on.')
      :(localStandby?(ordinaryStandbyNotice||'Local standby · listening locally for wake phrase (no cloud audio). Tap Disconnect to stop.'):cloudWakeStatus||(!cloudReady?'Gemini is unavailable here. Choose Local or use typed commands.'
        :parked?'Gemini is ready. Tap Talk or Stop.':'Start Gemini only while parked. While armed, mic audio is sent to Google to detect the wake phrase.'));
    if(voiceModeNote)voiceModeNote.textContent=note;
    geminiLiveSection.hidden=voiceMode!=='gemini';
    if(geminiStartButton)geminiStartButton.disabled=!cloudReady||parked||userDisabled||document.hidden;
    if(wakeControl)wakeControl.hidden=voiceMode!=='local';
    if(wakePhraseSet)wakePhraseSet.hidden=voiceMode!=='local';
    const localModels=$('#tmSttModelControl');
    if(localModels)localModels.hidden=voiceMode!=='local';
    if(sttModelGeminiOption){sttModelGeminiOption.hidden=true;sttModelGeminiOption.disabled=true;}
    if(mic)mic.hidden=voiceMode!=='local';
    if(voiceDock)voiceDock.textContent=voiceMode==='gemini'&&(cloudWake?.active||isGeminiLiveActive())?'Gemini mic on':'Voice';
    syncLegacyMicDisabled();
    aura?.setVoiceControls?.({mode:voiceMode,available:voiceMode!=='off'&&
      (voiceMode==='local' ? voiceAvailable : parked && !isGeminiLiveActive()),
      micLabel:voiceMode==='gemini'?(parked?'Stop Gemini':localStandby?'Disconnect':'Start Gemini (parked)')
        :voiceMode==='local'?(handsFree?.enabled?(localStandby?'Disconnect':'Turn wake off'):'Turn wake on'):'',
      micDisabled:voiceMode==='gemini'?(localStandby?false:!cloudReady):!voiceAvailable,
      status:voiceMode==='gemini'&&(localStandby||isGeminiLiveActive()||geminiLiveClient?.state==='error'||
        geminiLiveClient?.playbackRetry||geminiLiveClient?.privateToolRetry||geminiLiveClient?.playbackFeedback)?geminiState.textContent:note,
      fullscreenFallback:voiceMode==='gemini'&&Boolean(geminiFullscreenFallback),
    });
  }
  function setVoiceMode(value){
    if(!['off','local','gemini'].includes(value)||value===voiceMode)return;
    voiceMode=value;
    ordinaryAutostartEpoch++;ordinaryAutostartPending=false;ordinaryLocalStandby=false;ordinaryStandbyNotice='';
    if(value==='off')ordinaryAutostartStopped=true;
    try{localStorage.setItem(VOICE_MODE_KEY,value);}catch{}
    switchingVoiceMode=true;
    try{
      stopGeminiLive({resetParked:true,resetMode:true});
      if(handsFree.enabled)handsFree.disable();
      cancelPendingVoice();micEpoch++;
      if(activePlannerVoice){modelGeneration++;modelBusy=false;activePlannerVoice=false;}
      if(activeIssueVoice){generation++;busy=false;activeIssueVoice=false;}
      cancelMic({preserveWake:true});
      localStt.dispose();
    }finally{
      switchingVoiceMode=false;
      renderVoiceMode();
    }
  }
  function startParkedGemini(event){
    if(voiceMode!=='gemini'||userDisabled||document.hidden||!geminiLiveEnabled||
       !geminiLiveBrowserSupported||!geminiCommandSttAvailable||!geminiLiveClient||
       geminiLiveClient.parkedAcknowledged||isLegacyVoiceCommandActive())return false;
    if(handsFree.enabled){
      switchingVoiceMode=true;
      try{handsFree.disable();}finally{switchingVoiceMode=false;}
    }
    localStt.dispose();
    geminiParked.checked=true;
    geminiLiveClient.setParkedAcknowledged(true);
    geminiLiveClient.unlockPlayback(event);
    geminiFullscreenRouter?.setOptIn?.(geminiCapabilities.fullscreenEnabled);
    geminiLiveClient.setMode('handsfree');
    if(!cloudWake)cloudWake=createTeslaMonCloudWake({
      getUserMedia:constraints=>navigator.mediaDevices.getUserMedia(constraints),
      canListen:()=>voiceMode==='gemini'&&!userDisabled&&!document.hidden&&
        Boolean(geminiLiveClient?.parkedAcknowledged),
      onState:(phase,message)=>{
        cloudWakePhase=phase;
        cloudWakeStatus=message;
        if(phase==='off'&&message){
          geminiParked.checked=false;
          geminiLiveClient.setParkedAcknowledged(false);
          geminiFullscreenRouter?.setOptIn?.(false);
        }
        syncGeminiLiveUI();
      },
      onWake:({keyword,stream})=>{
        clearGeminiTranscript();
        cloudWakeStatus='';
        return geminiLiveClient.onLocalWake({keyword,stream});
      },
    });
    void cloudWake.arm();
    return true;
  }
  function startDirectGemini(oneShot,event){
    if(voiceMode!=='gemini'||!geminiLiveClient?.parkedAcknowledged||
       userDisabled||document.hidden||isLegacyVoiceCommandActive())return false;
    if(cloudWake?.active)cloudWake.stop('');
    cloudWakeStatus='';cloudWakePhase='off';
    if(isGeminiLiveActive())return false;
    geminiLiveClient.unlockPlayback(event);
    if(oneShot){
      geminiLiveClient.setMode('handsfree');
      return geminiLiveClient.onLocalWake({});
    }
    geminiLiveClient.setMode('ptt');
    return geminiLiveClient.start();
  }
  function disconnectOrdinaryLocalStandby({userStopped=true,reason='Disconnected. Microphone off.'}={}){
    spokenPublicSearchConfirm?.clear?.('disconnected');
    ordinaryAutostartEpoch++;
    ordinaryAutostartPending=false;
    ordinaryLocalStandby=false;
    ordinaryStandbyNotice='';
    if(userStopped)ordinaryAutostartStopped=true;
    geminiStartedHandsFreeMic=false;
    if(geminiLiveClient&&!geminiLiveClient.parkedAcknowledged){
      geminiLiveClient.setBrowserConversationReady?.(false);
      geminiLiveClient.stop({resetMode:true,reason});
    }
    if(handsFree?.enabled)handsFree.disable(reason);
    if(geminiLiveEnabled)syncGeminiLiveUI();
    else renderVoiceMode();
  }
  // Seam for future owner-authenticated ordinary-browser conversation path
  // without private tools (distinct server scope from parked ticket).
  // Not implemented in this offline/local-wake standby slice: never opens
  // cloud audio or sets parkedAcknowledged.
  function handleOrdinaryBrowserStandbyWake({keyword=null,signal=null,stream=null}={}){
    if(geminiLiveClient&&geminiCapabilities.browserConversationAvailable&&
       geminiLiveClient.browserConversationReady&&!geminiLiveClient.parkedAcknowledged&&
       !userDisabled&&!document.hidden&&!ordinaryAutostartStopped&&voiceMode==='gemini'){
      clearGeminiTranscript();
      ordinaryStandbyNotice='';
      return geminiLiveClient.onLocalWake({keyword,signal,stream});
    }
    for(const track of stream?.getTracks?.()||[])try{track.stop();}catch{}
    ordinaryStandbyNotice='Local wake heard · browser conversation unavailable (no cloud audio sent).';
    if(geminiLiveEnabled)syncGeminiLiveUI();
    else renderVoiceMode();
    return false;
  }
  async function maybeStartOrdinaryLocalStandby({authenticated=false,wakeSupported=false}={}){
    if(typeof resolveOrdinaryBrowserVoiceAutostart!=='function')return false;
    if(!ordinaryBrowserHint.isOrdinaryBrowser||ordinaryAutostartStopped||ordinaryAutostartPending||
       ordinaryLocalStandby||!wakeSupported||handsFree?.enabled||cloudWake?.active||
       isGeminiLiveActive()||isLegacyVoiceCommandActive()||
       (voiceMode==='gemini'&&geminiLiveClient?.parkedAcknowledged))return false;
    if(voiceMode!=='local'&&voiceMode!=='gemini')return false;
    if(voiceMode==='local'&&!voiceAvailable)return false;
    if(voiceMode==='gemini'&&(!geminiLiveEnabled||!geminiLiveBrowserSupported))return false;
    ordinaryAutostartPending=true;
    const epoch=++ordinaryAutostartEpoch;
    const stillValid=()=>epoch===ordinaryAutostartEpoch&&!userDisabled&&!document.hidden&&
      !ordinaryAutostartStopped&&voiceMode!=='off'&&!cloudWake?.active&&!isGeminiLiveActive();
    try{
      const decision=await resolveOrdinaryBrowserVoiceAutostart({
        authenticated:authenticated===true,
        ordinaryBrowserContext:ordinaryBrowserHint.isOrdinaryBrowser===true,
        tabVisible:document.hidden!==true,
        explicitOff:Boolean(userDisabled||voiceMode==='off'),
        explicitStop:Boolean(ordinaryAutostartStopped),
        permissions:navigator.permissions,
      });
      if(!decision.allow||decision.mode!=='local_wake_standby'||!stillValid())return false;
      if(handsFree?.enabled)return false;
      ordinaryLocalStandby=true;
      ordinaryStandbyNotice='';
      const canArmBrowserConversation=voiceMode==='gemini'&&geminiCapabilities.browserConversationAvailable&&
        geminiLiveClient&&!geminiLiveClient.parkedAcknowledged;
      if(voiceMode==='gemini')geminiStartedHandsFreeMic=true;
      if(canArmBrowserConversation){
        geminiLiveClient.setBrowserConversationReady?.(true);
        geminiLiveClient.setMode('handsfree');
      }
      const started=await handsFree.enable();
      if(!started||!stillValid()){
        ordinaryLocalStandby=false;
        if(voiceMode==='gemini')geminiStartedHandsFreeMic=false;
        if(canArmBrowserConversation)geminiLiveClient.setBrowserConversationReady?.(false);
        if(handsFree?.enabled)handsFree.disable();
        if(geminiLiveEnabled)syncGeminiLiveUI();
        else renderVoiceMode();
        return false;
      }
      if(geminiLiveEnabled)syncGeminiLiveUI();
      else renderVoiceMode();
      return true;
    }catch{
      ordinaryLocalStandby=false;
      if(voiceMode==='gemini')geminiStartedHandsFreeMic=false;
      if(geminiLiveEnabled)syncGeminiLiveUI();
      else renderVoiceMode();
      return false;
    }finally{
      if(epoch===ordinaryAutostartEpoch)ordinaryAutostartPending=false;
    }
  }
  voiceModePicker?.addEventListener('change',()=>setVoiceMode(voiceModePicker.value));
  const panelPreviewContainer=$('#tmPanelCommandPreview');
  const renderPanelPreview=createTeslaMonCommandPreviewView({container:panelPreviewContainer});
  const commandPreview=createTeslaMonCommandPreview({
    isVisible:attempt=>!document.hidden&&!userDisabled&&(
      attempt.entry===null?opened&&!pet.hidden:attempt.entry===activeAuraEntry&&aura.active),
    render:(attempt,view)=>{
      if(attempt.entry===null){
        const focusedInPreview=panelPreviewContainer.contains(document.activeElement);
        renderPanelPreview(view);
        if(focusedInPreview&&opened&&!panel.hidden&&!pet.hidden&&
           (!document.activeElement||!panel.contains(document.activeElement)||
            document.activeElement.closest?.('[hidden]'))){
          const target=!mic.disabled?mic:$('#tmClose');
          try{target.focus({preventScroll:true});}catch{target.focus();}
        }
      }else {
        aura.setCommandPreview(view,{entry:attempt.entry});
        if(!view&&!attempt.preserveAuraStatus&&aura.active&&attempt.entry===activeAuraEntry)
          auraStage('standby',auraHoldHint,{entry:attempt.entry});
      }
    },
    onEnd:stopCommandWork,
  });
  const playbackRevision=()=>globalThis.YTStreamerMediaAgent?.get_playback_revision?.();
  window.addEventListener('yt-streamer:playback-intent',event=>{
    const attempt=commandPreview.active;
    if(!attempt?.watchPlayback)return;
    if(event.detail?.owner===attempt.signal)attempt.playbackRevision=event.detail.revision;
    else commandPreview.cancel();
  });
  const playerState=()=>{
    try{return globalThis.YTStreamerMediaAgent?.get_player_state?.()||null;}catch{return null;}
  };
  function closeAura(){
    if(commandPreview.active?.entry!=null)commandPreview.cancel();
    startupAuraEntry=null;urlAuraEntry=null;
    auraRetryEntry=null;
    aura.close();activeAuraEntry=null;voiceAuraEntry=null;
    if(geminiPlaybackPrompt)routeGeminiOwnerTurn.clearPendingPrivateQuery();
    attachGeminiPlaybackConfirm();
    if(playbackTimer!==null){clearTimeout(playbackTimer);playbackTimer=null;}
    if(!userDisabled&&!fullscreenActive())pet.hidden=false;
  }
  function finishVoiceAura(owner,entry){
    // A late result from wake A must never close the presentation opened by B.
    if(owner===null||owner!==voiceOwner||!entry||entry!==voiceAuraEntry||entry!==activeAuraEntry)return false;
    auraVoiceFlow=false;
    closeAura();
    return true;
  }
  function retainVoiceAura(owner,entry){
    // Rejected and incomplete commands keep their Aura presentation for retry.
    if((owner!==null&&owner!==voiceOwner)||!entry||entry!==activeAuraEntry||
       (owner!==null&&entry!==voiceAuraEntry))return false;
    auraVoiceFlow=false;
    auraRetryEntry=entry;
    if(entry===voiceAuraEntry)voiceAuraEntry=null;
    return true;
  }
  function observeAuraPlayback(){
    playbackTimer=null;
    if(!aura.active||document.hidden)return;
    const phase=playerState()?.playback_phase;
    // A wake may begin during playback. Its old playing state must not
    // immediately dismiss the newly accepted wake while pause is in flight.
    const voiceInFlight=commandPreview.active?.entry===activeAuraEntry||['preparing','recording','processing'].includes(handsFree?.state);
    if(phase==='playing'&&!wakePauseGuard&&!voiceInFlight){
      closeAura();return;
    }
    playbackTimer=setTimeout(observeAuraPlayback,350);
  }
  function openAura({phase='standby',message='',fromWake=false,preview=false,startup=false,
    holdForFrames=false}={}){
    if(!auraEnabled||userDisabled||document.hidden)return null;
    if(!fromWake&&!preview&&!holdForFrames&&playerState()?.playback_phase==='playing')return null;
    commandPreview.cancel();
    startupAuraPending=false;
    auraRetryEntry=null;
    if(!startup)startupAuraEntry=null;
    wakePauseGuard=fromWake;
    activeAuraEntry=aura.open({phase,status:message,captureOnHold:startup||fromWake,captureOnTap:fullscreenActive()});
    attachGeminiPlaybackConfirm();
    urlAuraEntry=holdForFrames?activeAuraEntry:null;
    startupAuraEntry=startup?activeAuraEntry:null;
    if(playbackTimer!==null)clearTimeout(playbackTimer);
    playbackTimer=null;
    // A manual visual preview stays available even over an already-playing
    // video. It never pauses playback or starts capture.
    // A URL command must not close on stale/optimistic playing state.
    // Its own media observation closes the overlay after rendered frames.
    if(!preview&&!holdForFrames)playbackTimer=setTimeout(observeAuraPlayback,350);
    pet.hidden=true;
    renderVoiceMode();
    return activeAuraEntry;
  }
  function enterStartupAura(){
    // Mobile browsers can initialize a new document before its tab is visible.
    // Keep that first entry pending, then consume it once at first foreground.
    if(!startupAuraPending||document.hidden)return;
    startupAuraPending=false;
    openAura({phase:'standby',message:'Preparing TeslaMon…',startup:true});
  }
  function auraStage(phase,message,{entry=activeAuraEntry,kind='info'}={}){
    if(entry===null||entry!==activeAuraEntry||!aura.active)return false;
    aura.setPhase(phase,{entry});
    aura.setStatus(message,{entry,kind});
    return true;
  }
  function updateStartupAuraStatus(message,{error=false}={}){
    if(!startupAuraEntry||startupAuraEntry!==activeAuraEntry)return false;
    return auraStage(error?'error':'standby',message,
      {entry:startupAuraEntry,kind:error?'warn':'info'});
  }
  function setAuraEnabled(value,{persist=true}={}){
    auraEnabled=Boolean(value);
    auraToggle.checked=auraEnabled;
    auraToggleState.textContent=auraEnabled?'On':'Off';
    auraPreview.disabled=!auraEnabled;
    if(persist)try{localStorage.setItem(AURA_KEY,auraEnabled?'1':'0');}catch{}
    if(!auraEnabled){startupAuraPending=false;closeAura();}
    // The preference only arms future accepted wake phrases. It never takes
    // over the screen or starts voice capture by itself.
  }
  setAuraEnabled(auraEnabled,{persist:false});
  pet.dataset.disabled=String(userDisabled);
  restoreButton.hidden=!userDisabled;
  // Secure per-page session, never stored or shared with another tab.
  const tabSession=typeof crypto.randomUUID==='function'?crypto.randomUUID():
    (()=>{const b=crypto.getRandomValues(new Uint8Array(16));
      b[6]=(b[6]&15)|64;b[8]=(b[8]&63)|128;
      const h=Array.from(b,x=>x.toString(16).padStart(2,'0')).join('');
      return [h.slice(0,8),h.slice(8,12),h.slice(12,16),h.slice(16,20),h.slice(20)].join('-');})();
  const localPlayer=createTeslaMonLocalPlayer({selectCandidate:async({originalRequest,query,candidates,signal})=>{
    const answer=await post('/api/teslamon/select-candidate',{
      text:originalRequest,query,session:tabSession,candidates
    },'application/json',signal);
    return answer;
  }});
  const STT_MODEL_KEY='ytStreamerTeslaMonSttModelV1';
  const MOONSHINE_ID='moonshine-tiny-streaming';
  const GEMINI_STT_ID=typeof GEMINI_COMMAND_STT_MODEL_ID==='string'?GEMINI_COMMAND_STT_MODEL_ID:'gemini-3.5-transcribe-live';
  const GEMINI_STT_LABEL=typeof GEMINI_COMMAND_STT_LABEL==='string'?GEMINI_COMMAND_STT_LABEL:'Gemini transcription · sends spoken commands to Google';
  const LOCAL_STT_MODEL_HELP='Audio stays in this browser. Switching Moonshine reloads this page. Embedded website players need Whisper Tiny or Base; reopen the player after switching. Base uses more memory.';
  const STT_PAGE_MODE_KEY='tm_stt_mode';
  const isMoonshinePage=new URLSearchParams(location.search).get(STT_PAGE_MODE_KEY)==='moonshine';
  const validSttModel=id=>['whisper-tiny.en','whisper-base.en',MOONSHINE_ID].includes(id);
  // The page URL decides whether the full UI is isolated. Storage picks the
  // Whisper model only for ordinary pages, so browser Back cannot strand WASM
  // on a non-isolated page or silently leave it running on video pages.
  let initialSttModel=isMoonshinePage?MOONSHINE_ID:'whisper-tiny.en';
  if(!isMoonshinePage)try{
    const stored=localStorage.getItem(STT_MODEL_KEY);
    if(stored==='whisper-tiny.en'||stored==='whisper-base.en')initialSttModel=stored;
  }catch{}
  const localStt=createTeslaMonLocalStt({modelId:initialSttModel});
  let selectedSttModel=initialSttModel;
  const isGeminiCommandSttSelected=()=>geminiCommandSttAvailable&&selectedSttModel===GEMINI_STT_ID;
  sttModelSelect.value=initialSttModel;
  let activeTranscript=null,captureActive=false,sttModelMessage=isMoonshinePage&&!globalThis.crossOriginIsolated?
    'Moonshine WASM is unsupported in this browser security context. Select Whisper Tiny to leave isolated mode.':'';
  let selected=null,enabled=false,busy=false,modelBusy=false,opened=false,
    captureBinding=null,speech=null,speechMode=null,generation=0,micEpoch=0,voiceAvailable=false,
    wakeInputChanged=false,wakeHandled=false,
    panelRevision=0,fullscreenSeen=false,dismissedForSuccess=false,auraVoiceFlow=false;
  let previewExpandedPlayer=false;
  const WAKE_KEY='ytStreamerTeslaMonWakePhrasesV1';
  let selectedWakeKeywords=[...TESLAMON_WAKE_KEYWORDS];
  try {
    const stored=JSON.parse(localStorage.getItem(WAKE_KEY)||'null');
    selectedWakeKeywords=restoreTeslaMonWakeKeywords(stored)||[...TESLAMON_WAKE_KEYWORDS];
    if(Array.isArray(stored)&&stored.includes('hey_luna')) {
      try{localStorage.setItem(WAKE_KEY,JSON.stringify(selectedWakeKeywords));}
      catch{/* Disabled storage must not discard this visit's migrated selection. */}
    }
  } catch { selectedWakeKeywords=[...TESLAMON_WAKE_KEYWORDS]; }
  const wakePhraseInputs=Array.from(wakePhraseSet.querySelectorAll('input[name="tmWakePhrase"]'));
  function renderWakePhraseSelection(message='Any selected phrase can wake TeslaMon.'){
    for(const checkbox of wakePhraseInputs)checkbox.checked=selectedWakeKeywords.includes(checkbox.value);
    const locked=Boolean(handsFree?.enabled)||handsFree?.state==='starting';
    wakePhraseSet.disabled=locked;
    wakePhraseHelp.textContent=locked?'Turn Mic Off to change wake phrases.':message;
  }
  for(const checkbox of wakePhraseInputs)checkbox.addEventListener('change',()=>{
    const next=wakePhraseInputs.filter(option=>option.checked).map(option=>option.value);
    const valid=normalizeTeslaMonWakeKeywords(next);
    if(!valid){renderWakePhraseSelection('Select at least one wake phrase.');return;}
    selectedWakeKeywords=valid;
    try{localStorage.setItem(WAKE_KEY,JSON.stringify(selectedWakeKeywords));}catch{/* Storage can be disabled; this visit still works. */}
    renderWakePhraseSelection();
  });

  function status(message,type='info',owner=null){
    if(owner!==null&&owner!==voiceOwner)return;
    state.textContent=message;state.dataset.kind=type;face.dataset.state=type;
  }
  // Keep the puppy seated during passive wake-word scanning; a recognized
  // wake word stands it up, and active work runs it in place.
  function syncPetMotion(){
    pet.dataset.motion=getTeslaMonPetMotion({
      wakeState:pet.dataset.wake,modelBusy,busy
    });
  }
  function isSttModelLocked(){
    // A passive wake-word listener is not an active transcription. Allow the
    // user to choose a model while listening; the change handler stops its mic
    // first so no wake worker competes with the new engine.
    const phase=handsFree?.state;
    return captureActive||Boolean(activeTranscript)||Boolean(pendingVoice)||busy||modelBusy||
      Boolean(handsFree?.enabled&&phase!=='listening')||
      Boolean(handsFree&&!['off','error','listening'].includes(phase));
  }
  function renderSttModelState(message=sttModelMessage){
    const state=localStt.getState(),micBusy=isSttModelLocked();
    const geminiSelected=isGeminiCommandSttSelected();
    if(sttModelGeminiOption){
      sttModelGeminiOption.hidden=true;
      sttModelGeminiOption.disabled=true;
    }
    sttModelSelect.disabled=micBusy;
    sttModelSelect.value=geminiSelected?GEMINI_STT_ID:state.selectedModelId;
    pet.dataset.sttProvider=geminiSelected?'gemini':'local';
    if(cloudSttNotice){
      cloudSttNotice.hidden=!geminiSelected;
      cloudSttNotice.textContent=geminiSelected?GEMINI_STT_LABEL:'';
    }
    if(sttModelHelp){
      sttModelHelp.textContent=geminiSelected
        ? `${GEMINI_STT_LABEL}. Only bounded spoken commands after hold, retry, or wake are sent; wake listening stays local. Switch back to Whisper anytime for offline mode.`
        : LOCAL_STT_MODEL_HELP;
    }
    if(!geminiSelected&&!state.loaded&&message.includes('warm and ready'))message='';
    if(!geminiSelected&&state.selectedModelId===MOONSHINE_ID&&!globalThis.crossOriginIsolated)
      message='Moonshine requires browser isolation. Embedded website players are unavailable in this mode. Choose Whisper Tiny or Base, then reopen the player.';
    const current=message||(geminiSelected
      ? `${GEMINI_STT_LABEL}.`
      : `${state.selectedModel.label} selected${state.loaded?' and ready':' · loads locally on the first voice command'}.`);
    const hint=micBusy?' Finish the current voice or playback command before changing models.':
      handsFree?.enabled?' Changing the model turns Mic Off; turn it back on afterward.':'';
    sttModelState.textContent=current+hint;
    if(geminiLiveEnabled)syncGeminiLiveUI();
  }
  function collapseControls({focusFace=false,preserveAutoSend=false}={}) {
    opened=false;panel.hidden=true;face.setAttribute('aria-expanded','false');
    if(!preserveAutoSend)autoSend.cancel();
    if(commandPreview.active?.entry===null)commandPreview.cancel();
    if(pet.contains(document.activeElement))document.activeElement.blur?.();
    if(focusFace&&!pet.hidden)face.focus();
  }
  function showPet({focus=false}={}) {
    if(userDisabled)return;
    dismissedForSuccess=false;
    pet.hidden=false;
    if(focus)focusCommand({requestKeyboard:true});
  }
  function hidePet({fullscreen=false}={}) {
    collapseControls();
    // Do not strand the user behind an invisible microphone-off assistant.
    // Native/in-page fullscreen is the exception: the player must stay clear.
    if(fullscreen||handsFree.enabled&&handsFree.state!=='off'&&handsFree.state!=='error')
      pet.hidden=true;
  }
  function fullscreenActive() {
    const kind=globalThis.YTStreamerTeslaMonFullscreen?.kind?.();
    return kind==='native'||kind==='in_page'||
      document.body.classList.contains('screen-fullscreen')||
      Boolean(document.fullscreenElement||document.webkitFullscreenElement);
  }
  function monitorFullscreen() {
    // Native fullscreen only paints descendants of its fullscreen element.
    // Temporarily move TeslaMon there so Hey Jarvis can recall it.
    const root=document.fullscreenElement||document.webkitFullscreenElement;
    if(root&&!root.contains(pet))root.append(pet);
    else if(!root&&pet.parentElement!==document.body)document.body.append(pet);
    aura.attachToFullscreen();
    const dockHost=root||document.body;
    if(voiceDock.parentElement!==dockHost)dockHost.append(voiceDock);
    if(geminiAction.parentElement!==dockHost)dockHost.append(geminiAction);
    attachGeminiPlaybackConfirm();
    const now=fullscreenActive();
    voiceDock.hidden=!now||userDisabled;
    if(now&&!fullscreenSeen) {
      fullscreenSeen=true;
      hidePet({fullscreen:true});
    }else if(!now&&fullscreenSeen) {
      fullscreenSeen=false;
      if(!userDisabled&&(previewExpandedPlayer||!dismissedForSuccess||!handsFree.enabled))pet.hidden=false;
      previewExpandedPlayer=false;
    }
  }
  function attachGeminiPlaybackConfirm(){
    const host=(aura?.active&&aura.element)||document.fullscreenElement||document.webkitFullscreenElement||document.body;
    if(geminiPlaybackConfirm.parentElement!==host)host.append(geminiPlaybackConfirm);
  }
  function dismissAfterSuccess(response,tool,requestRevision) {
    if(aura.active)return; // Non-video success retains Aura.
    if(!shouldDismissTeslaMon({
      response,tool,requestRevision,panelRevision,
      hasDraft:Boolean(input.value.trim()),panelOpen:opened,fullscreen:fullscreenSeen
    }))return;
    dismissedForSuccess=true;
    hidePet();
  }
  function focusCommand({requestKeyboard=false}={}){
    if(!opened){
      opened=true;
      panel.hidden=false;
      panel.scrollTop=0;
      face.setAttribute('aria-expanded','true');
    }
    alignPanel();
    try{input.focus({preventScroll:true});}catch{input.focus();}
    // Only a real user tap may allow opening the virtual keyboard. A wake-word
    // callback can still focus the field even when Tesla blocks the keyboard.
    if(requestKeyboard){
      try{const attempt=navigator.virtualKeyboard?.show?.();attempt?.catch?.(()=>{});}catch{}
    }
  }
  // Tesla's native keyboard dictation, paste and typing all arrive as text.
  // Never assume input events identify their actual source.
  const autoSend=createTeslaMonAutoSend({
    readText:()=>input.value,
    canSend:()=>(opened||auraVoiceFlow)&&enabled&&localPlayer.ready&&!modelBusy&&!busy&&!document.hidden,
    send:text=>{
      // One wake invocation can produce BOTH native keyboard text and a
      // browser-local transcript. The first source to dispatch wins that wake.
      if(wakeInputChanged&&wakeHandled){
        wakeInputChanged=false;
        if(input.value.trim()===text)input.value='';
        status('This wake command was already sent.','ok');
        return;
      }
      if(wakeInputChanged){
        wakeHandled=true;
        if(['recording','processing'].includes(handsFree.state))micEpoch++;
      }
      auraVoiceFlow=false;
      void interpret(text,{allowClosed:true});
    },
  });
  // A voice transcript owns its two-second grace and subsequent dispatch.
  // Typing uses the separate, unchanged auto-send scheduler.
  function cancelPendingVoice({preserveDraft=false}={}){
    const task=pendingVoice;
    if(!task)return false;
    pendingVoice=null;
    clearTimeout(task.timer);
    task.signal?.removeEventListener('abort',task.onAbort);
    if(!preserveDraft&&input.value.trim()===task.text)input.value='';
    if(geminiLiveEnabled)syncGeminiLiveUI();
    task.resolve(false);
    return true;
  }
  function scheduleVoiceCommand(text,{signal,isCurrent,owner,entry,buttonAttempt}){
    cancelPendingVoice({preserveDraft:true});
    return new Promise(resolve=>{
      if(signal?.aborted||!isCurrent()){resolve(false);return;}
      const task={text,signal,resolve,timer:null,onAbort:null};
      pendingVoice=task;
      if(geminiLiveEnabled)syncGeminiLiveUI();
      task.onAbort=()=>{if(pendingVoice===task)cancelPendingVoice();};
      signal?.addEventListener('abort',task.onAbort,{once:true});
      task.timer=setTimeout(()=>{
        if(pendingVoice!==task)return;
        pendingVoice=null;
        signal?.removeEventListener('abort',task.onAbort);
        if(geminiLiveEnabled)syncGeminiLiveUI();
        if(signal?.aborted||!isCurrent()||input.value.trim()!==text){
          resolve(false);return;
        }
        if(!buttonAttempt)wakeHandled=true;
        auraVoiceFlow=false;
        auraStage('thinking','Understanding your request…',{entry});
        void interpret(text,{allowClosed:true,signal,owner,entry,voice:true,buttonAttempt})
          .finally(()=>resolve(true));
      },2000);
    });
  }
  // Attempt foreground wake listening on each page load, using ordinary
  // browser microphone permission. Off stays off until re-enabled this visit.
  function updateWakeUI({state:phase='off',message,keyword,score,invocationId,handoff=false}={}){
    if(invocationId!==undefined&&phase!=='preparing'&&invocationId!==voiceOwner)return;
    if(invocationId!==undefined&&phase==='preparing'&&invocationId<voiceOwner)return;
    const isOn=handsFree?.enabled??phase==='starting';
    wakeControl.dataset.active=String(isOn);
    wakeControl.dataset.error=String(phase==='error'||phase==='recovering');
    pet.dataset.wake=phase;
    pet.dataset.mic=isOn&&phase!=='error'?'on':'off';
    syncPetMotion();
    face.setAttribute('aria-description','Hands-free microphone: '+(message||phase));
    wakeToggle.textContent=isOn?(ordinaryLocalStandby&&voiceMode==='local'?'Disconnect':'Mic On'):'Mic Off';
    wakeToggle.setAttribute('aria-pressed',String(isOn));
    wakeToggle.setAttribute('aria-label',isOn?
      'Turn hands-free microphone off':'Turn hands-free microphone on');
    renderWakePhraseSelection();
    wakeState.textContent=message||(
      phase==='listening'?'Waiting for wake phrase':
      phase==='recording'?'Recording command':
      phase==='preparing'?'Pausing playback':
      phase==='processing'?'Processing command':
      phase==='handed_off'?'Handed off to Gemini Live':
      phase==='starting'?'Requesting microphone permission…':'Off');
    if((phase==='off'||phase==='error')&&ordinaryLocalStandby){
      ordinaryLocalStandby=false;
      geminiStartedHandsFreeMic=false;
      ordinaryStandbyNotice='';
      if(geminiLiveClient&&!geminiLiveClient.parkedAcknowledged){
        geminiLiveClient.setBrowserConversationReady?.(false);
      }
      if(geminiLiveEnabled)syncGeminiLiveUI();
    }
    if((phase==='off'||phase==='error')&&!geminiHandsFreePending&&
       (geminiHandsFree?.checked||geminiLiveClient?.mode==='handsfree'||geminiLiveClient?.handsFreeActive)){
      stopGeminiLive({
        resetMode:true,
        reason:phase==='error'
          ?'Hands-free stopped because the microphone became unavailable.'
          :'Hands-free disabled because the microphone is off.',
      });
    }
    syncLegacyMicDisabled();
    renderSttModelState();
    if(switchingVoiceMode)return;
    if(commandPreview.active&&phase!=='off'&&phase!=='error'&&phase!=='preparing')return;
    if(phase==='preparing'){
      if(handoff){
        geminiWakeHandoffPending=true;
        voiceOwner=invocationId||voiceOwner+1;
        if(geminiLiveEnabled)syncGeminiLiveUI();
        return;
      }
      geminiWakeHandoffPending=false;
      commandPreview.cancel();
      voiceOwner=invocationId||voiceOwner+1;
      wakeInputChanged=Boolean(input.value.trim());wakeHandled=false;
      panelRevision++;
      if(auraEnabled&&!userDisabled){
        auraVoiceFlow=true;
        collapseControls({preserveAutoSend:true});
        voiceAuraEntry=openAura({phase:'preparing',message:'Pausing video before recording…',fromWake:true});
      }else {
        voiceAuraEntry=null;
        showPet({focus:false}); // Wake never requests an on-screen keyboard.
      }
    }else if(phase==='handed_off'){
      geminiWakeHandoffPending=false;
      wakePauseGuard=false;
      if(geminiLiveEnabled)syncGeminiLiveUI();
      return;
    }else if(phase==='recording'){
      // Pause has succeeded before recording is emitted. Keep the old player
      // snapshot from dismissing this capture; the guard is only needed while
      // preparing and must not depend on a possibly stale state read.
      wakePauseGuard=false;
      auraStage('listening',isGeminiCommandSttSelected()?'Recording your command (Gemini cloud)…':'Recording your command…',{entry:voiceAuraEntry});
    }else if(phase==='processing'){
      auraStage('transcribing',isGeminiCommandSttSelected()?'Processing Gemini command…':'Understanding your request…',{entry:voiceAuraEntry});
    }else if(phase==='no_speech'){
      auraStage('error',"I didn't catch that. Hold to try again.",{entry:voiceAuraEntry,kind:'warn'});
      retainVoiceAura(invocationId||voiceOwner,voiceAuraEntry);
    }else if(phase==='recovering'){
      if(geminiWakeHandoffPending){
        geminiWakeHandoffPending=false;
        wakePauseGuard=false;
        if(geminiLiveEnabled){
          syncGeminiLiveUI();
          geminiState.dataset.kind='warn';
          geminiState.textContent='Could not pause playback before Gemini Live. Say a wake phrase to try again.';
        }
        return;
      }
      // A failed pause no longer owns the old playing snapshot. If frames
      // continue, observed playback must be allowed to reveal the player.
      wakePauseGuard=false;
      auraStage('error','I could not pause the video. Hold to try again.',{entry:voiceAuraEntry,kind:'warn'});
      status('Playback pause did not complete. Try the wake phrase again.','warn',voiceOwner);
      retainVoiceAura(invocationId||voiceOwner,voiceAuraEntry);
    }else if(phase==='cooldown'){
      geminiWakeHandoffPending=false;
      wakePauseGuard=false;
      const standbyEntry=voiceAuraEntry??activeAuraEntry;
      if(auraRetryEntry!==standbyEntry){
        if(/no command/i.test(message||'')){
          auraStage('error',"I didn't catch that. Hold to try again.",{entry:standbyEntry,kind:'warn'});
          retainVoiceAura(invocationId||voiceOwner,voiceAuraEntry);
        }else if(/pause/i.test(message||'')){
          auraStage('error','I could not pause the video. Hold to try again.',{entry:standbyEntry,kind:'warn'});
          retainVoiceAura(invocationId||voiceOwner,voiceAuraEntry);
        }else{
          auraStage('standby','Rearming wake detection…',{entry:standbyEntry});
          finishVoiceAura(invocationId||voiceOwner,voiceAuraEntry);
        }
      }
    }else if(phase==='listening'){
      // A newly opened visual can follow the global wake-standby state
      // without accepting an older invocation's transcript or action result.
      if(startupAuraEntry===activeAuraEntry&&aura.phase==='standby')
        updateStartupAuraStatus(auraHoldHint);
      else if(voiceAuraEntry!==null&&auraRetryEntry!==activeAuraEntry)
        auraStage('standby','Say a wake phrase',{entry:voiceAuraEntry});
    }else if(phase==='starting'){
      updateStartupAuraStatus(message||'Requesting microphone permission…');
    }else if(phase==='off'||phase==='error'){
      if(urlAuraEntry&&urlAuraEntry===activeAuraEntry&&aura.active){
        // URL playback is independent of mic status: an "Off" event must not
        // hide its received request, planner progress or frame wait.
      }else if(startupAuraEntry&&startupAuraEntry===activeAuraEntry&&aura.active){
        // Bootstrap updates describe startup Aura without dismissing the
        // presentation or revealing the paw over it.
        const startupMessage=phase==='error'?(message||'Voice unavailable'):auraHoldHint;
        auraStage(phase==='error'?'error':'standby',startupMessage,{entry:startupAuraEntry,kind:phase==='error'?'warn':'info'});
      }else if(phase==='error'&&voiceAuraEntry===activeAuraEntry&&aura.active){
        auraStage('error',message||'Voice stopped. Hold to try again.',
          {entry:voiceAuraEntry,kind:'warn'});
        retainVoiceAura(invocationId||voiceOwner,voiceAuraEntry);
      }else{
        if(phase==='off'&&activeAuraEntry!==null&&message&&message!=='Off')
          auraStage('standby',message,{entry:activeAuraEntry});
        else if(phase==='off')closeAura();
        else finishVoiceAura(invocationId||voiceOwner,voiceAuraEntry);
        auraVoiceFlow=false;
        if(!fullscreenActive())pet.hidden=false;
      }
    }
    if(phase==='error')status(wakeState.textContent,'warn');
  }
  async function pausePlaybackDuringCommand({signal}={}){
    // Priority same-tab pause cannot queue behind an unsettled play/resume.
    if(signal?.aborted)throw new Error('Playback pause cancelled');
    window.YTStreamerAudiobooks?.pauseForVoice();
    const agent=globalThis.YTStreamerMediaAgent;
    if(typeof agent?.execute!=='function')throw new Error('Same-tab pause unavailable');
    const result=await agent.execute('pause_for_voice',{}, {signal});
    if(signal?.aborted)throw new Error('Playback pause cancelled');
    if(result?.status!=='completed')throw new Error('Playback pause unavailable');
    // Cleanup intentionally does NOT resume video.
    return ()=>{};
  }
  function createWakeGeminiCapture(options){
    let delivered=false,recordingSeen=false;
    return createTeslaMonGeminiCommandSttCapture({
      getUserMedia:options.getUserMedia,
      maxDurationMs:options.maxDurationMs,
      fetchImpl:(url,init)=>fetch(url,init),
      WebSocketImpl:window.WebSocket,
      AudioContextImpl:window.AudioContext||window.webkitAudioContext,
      AudioWorkletNodeImpl:window.AudioWorkletNode,
      locationObj:location,
      timers:{setTimeout,clearTimeout},
      onState:info=>{
        if(info.state==='recording')recordingSeen=true;
        if(info.state==='stopping'&&!wakeInputChanged&&!wakeHandled&&!isGeminiLiveActive()){
          auraStage('transcribing','Finalizing Gemini transcription…',{entry:voiceAuraEntry});
          status('Finalizing Gemini transcription…','info',voiceOwner);
        }
        options.onState?.(info);
      },
      onInterim:text=>{
        if(delivered||wakeInputChanged||wakeHandled||isGeminiLiveActive())return;
        const preview=typeof text==='string'?text.trim():'';
        if(!preview)return;
        auraStage('listening','“'+preview.slice(0,110)+'”',{entry:voiceAuraEntry});
        status('Hearing “'+preview.slice(0,100)+'”…','info',voiceOwner);
      },
      onTranscript:transcript=>{
        if(delivered)return;
        delivered=true;
        options.onAudio?.({
          provider:'gemini',
          text:typeof transcript?.text==='string'?transcript.text.trim():'',
          model:transcript?.model||GEMINI_STT_ID,
        });
      },
      onError:error=>{
        if(delivered)return;
        if(error?.recoverable&&recordingSeen){
          delivered=true;
          options.onAudio?.({provider:'gemini',error});
          return;
        }
        options.onError?.(error);
      },
    });
  }
  handsFree=createTeslaMonHandsFree({
    releaseDetectorForCommands:true, armedIdleMs:60_000,
    getKeywords:()=>[...selectedWakeKeywords],
    isWakeInhibited:isGeminiLiveWakeInhibited,
    shouldHandoffWake:detection=>Boolean(
      voiceMode==='gemini'&&geminiLiveEnabled&&geminiLiveBrowserSupported&&!userDisabled&&!document.hidden&&
      ((ordinaryLocalStandby&&!geminiLiveClient?.parkedAcknowledged)||geminiLiveClient?.canClaimLocalWake?.(detection))
    ),
    onWakeHandoff:({keyword,signal,stream})=>{
      if(!geminiLiveClient||!geminiLiveEnabled||!geminiLiveBrowserSupported||userDisabled||document.hidden){
        return false;
      }
      if(ordinaryLocalStandby&&!geminiLiveClient.parkedAcknowledged){
        return handleOrdinaryBrowserStandbyWake({keyword,signal,stream});
      }
      clearGeminiTranscript();
      return geminiLiveClient.onLocalWake({keyword,signal,stream});
    },
    getUserMedia:options=>navigator.mediaDevices.getUserMedia(options),
    createDetector:async options=>{
      // Loading the ONNX runtime and weights only happens after Mic On.
      const module=await import('./teslamon-wake-worker-client.js?v=20261207-bounded-wake');
      return module.createTeslaMonWakeWorkerDetector(options);
    },
    createCapture:options=>isGeminiCommandSttSelected()
      ? createWakeGeminiCapture(options)
      : createTeslaMonCapture({
          ...options, MediaRecorder:window.MediaRecorder,
        }),
    createSilenceMonitor:options=>createTeslaMonSilenceMonitor(options),
    onAudio:(blob,{signal,invocationId,isCurrent})=>processCapturedAudio(blob,{allowClosed:true,signal,invocationId,isCurrent}),
    onState:info=>{updateWakeUI(info);renderVoiceMode();},
    onError:error=>{
      const name=String(error?.name||'');
      if(name==='NotAllowedError')
        status('Microphone permission denied. Allow access in browser settings.','warn');
    },
    duckPlayback:pausePlaybackDuringCommand,
  });
  renderSttModelState();
  sttModelSelect.addEventListener('change',async()=>{
    const requested=sttModelSelect.value;
    if(!validSttModel(requested)||isSttModelLocked()){
      renderSttModelState('Finish the current voice or playback command before changing models.');
      return;
    }
    if(requested===selectedSttModel)return;
    commandPreview.cancel({resumeWake:false});
    const stoppedWake=Boolean(handsFree.enabled);
    if(stoppedWake){
      // Release microphone tracks and the wake detector before any model
      // replacement or page navigation; do not silently reactivate recording.
      handsFree.disable();
      closeAura();auraVoiceFlow=false;
    }
    try{
      if(requested===MOONSHINE_ID||isMoonshinePage){
        // Moonshine's published WASM bundle needs SharedArrayBuffer; only the
        // explicitly selected main page gets COOP/COEP. Keep current UI and URL
        // parameters, and return to ordinary media headers for Whisper modes.
        if(requested!==GEMINI_STT_ID)try{localStorage.setItem(STT_MODEL_KEY,requested);}catch{}
        const url=new URL(location.href);
        if(requested===MOONSHINE_ID)url.searchParams.set(STT_PAGE_MODE_KEY,'moonshine');
        else url.searchParams.delete(STT_PAGE_MODE_KEY);
        window.location.assign(url.href);
        return;
      }
      if(requested===GEMINI_STT_ID){
        localStt.dispose();
        selectedSttModel=GEMINI_STT_ID;
        ensureGeminiManualCapture();
        sttModelMessage=`${GEMINI_STT_LABEL}. Wake listening stays local.`+
          (stoppedWake?' Mic Off — tap Mic On to resume wake listening.':'');
      }else{
        await localStt.setModel(requested);
        selectedSttModel=requested;
        try{localStorage.setItem(STT_MODEL_KEY,requested);}catch{}
        const label=requested==='whisper-base.en'?'Base English':'Tiny English';
        sttModelMessage=`${label} selected · about ${requested==='whisper-base.en'?79:43} MB model loads locally on the first voice command. Audio stays in this browser.`+
          (stoppedWake?' Mic Off — tap Mic On to resume wake listening.':'');
      }
    }catch(error){sttModelMessage=String(error?.message||'Could not change the transcription model.');}
    renderSttModelState();
  });
  renderWakePhraseSelection();
  wakeToggle.disabled=true;
  wakeToggle.addEventListener('click',()=>{
    if(handsFree.enabled||commandPreview.active){
      ordinaryAutostartStopped=true;
      ordinaryAutostartEpoch++;
      ordinaryAutostartPending=false;
      ordinaryLocalStandby=false;
      ordinaryStandbyNotice='';
      handsFree.disable();
      cancelPendingVoice();
      micEpoch++;
      if(activePlannerVoice){modelGeneration++;modelBusy=false;activePlannerVoice=false;}
      if(activeIssueVoice){generation++;busy=false;activeIssueVoice=false;}
      cancelMic({preserveWake:true});
      closeAura();auraVoiceFlow=false; // Mic Off cancels voice, not typed drafts.
    }else if(voiceMode==='local'&&voiceAvailable){
      ordinaryAutostartStopped=false;
      ordinaryLocalStandby=false;
      // getUserMedia is invoked synchronously on this trusted click.
      void handsFree.enable();
    }
  });
  updateWakeUI({state:'off',message:'Off'});
  renderVoiceMode();
  function report(response,action,{owner=null,entry=null,fromAuraHold=false,request=''}={}){
    // Dispatch acceptance is not evidence of playing frames.
    if(response?.status==='observed'&&response?.playbackPhase==='playing'){
      if(entry!==null&&entry===activeAuraEntry&&entry!==urlAuraEntry)closeAura();
    }else if(response?.status==='accepted')auraStage('acting','Waiting for playback…',{entry});
    else if(response?.status==='observed')auraStage('complete',fromAuraHold?'Done · hold to talk':'Done · say a wake phrase',{entry});
    else if(response?.status==='needs_user_gesture')auraStage('error','Use the player control',{entry,kind:'warn'});
    else if(response?.status==='unsupported'&&/^(?:the )?(?:video|youtube video)[.!?]*$/i.test(request.trim())){
      const heard=request.trim().replace(/[.!?]+$/,'');
      auraStage('error','I heard “'+heard+'.” Which video should I play?',{entry,kind:'warn'});
    }
    else if(response?.status==='unsupported')
      auraStage('error','Try a video title or a Home Assistant light command.',{entry,kind:'warn'});
    else if(response?.status==='uncertain'&&response.code?.startsWith('candidate_selection_'))
      auraStage('error','I found possible videos but could not choose confidently. Hold to retry with a title or creator.',{entry,kind:'warn'});
    else auraStage('error','Please try again',{entry,kind:'warn'});
    const feedback=(message,type='info')=>status(message,type,owner);
    const phase=response?.playbackPhase;
    if(response?.status==='observed'){
      if(action==='request_fullscreen'||action==='exit_fullscreen'){
        feedback(response.fullscreenMode==='none'?'Fullscreen exited.':
          'Fullscreen enabled in this tab.','ok');return;
      }
      const playback=phase==='playing'?'Playing in this tab':
        phase==='paused'?'Paused':('Player state: '+(phase||'available'));
      const fullscreen=response.fullscreenAttempt==='needs_user_gesture'?
        ' Tap Fullscreen directly in this tab.':
        response.fullscreenAttempt==='observed'?' Fullscreen enabled.':'';
      feedback(playback+fullscreen,'ok');
    }else if(response?.status==='accepted'){
      feedback('Command sent. Confirm playback on the player.'+
        (response.fullscreenAttempt==='needs_user_gesture'?
          ' Tap Fullscreen directly in this tab.':''));
    }
    else if(response?.status==='uncertain')feedback(
      response.code?.startsWith('candidate_selection_')?
        'I found possible videos but could not confidently choose one, so nothing was played. Try a more specific title.':
        'Result uncertain. Check player before retrying.','warn');
    else if(response?.status==='needs_user_gesture')feedback('Tap Fullscreen directly in this tab.','warn');
    else if(response?.status==='offline')feedback('This tab player is unavailable. Reload the page.','warn');
    else if(response?.status==='unsupported')
      feedback(response.code==='unsupported_voice_command'?
        'TeslaMon controls this tab and Home Assistant lights.':'Not supported by this player.','warn');
    else{
      const reasons={
        poweralx_worker_not_configured:'PowerALX transcription is not configured.',
        poweralx_worker_unavailable:'PowerALX worker did not finish the recording. Try voice again.',
        audio_normalization_failed:'iPhone audio could not be prepared for PowerALX. Try again.',
        normalized_audio_invalid:'The prepared iPhone recording was empty or too large.',
        normalized_audio_duration_mismatch:'PowerALX audio duration could not be verified.',
        poweralx_transcription_failed:'PowerALX could not transcribe this clip. Try again.',
        poweralx_timeout_or_cancelled:'PowerALX took too long. Try a shorter voice command.',
        poweralx_result_incomplete:'The transcript was incomplete. Please try again.',
        signed_access_required:'Open YT Streamer through your Cloudflare sign-in.',
        teslamon_unavailable:'TeslaMon is not enabled on this server.',
        unreconciled_prior_mutation:'An earlier action is uncertain. Reconcile before sending another.',
        target_busy:'Another command is running.',
        invalid_audio_payload:'Recording was empty or incomplete. Hold to talk for 2–3 seconds.',
        invalid_audio_container:'iPhone sent an unreadable audio recording. Try again or type a command.',
        invalid_audio_timing:'iPhone recording had no valid audio timing. Try again.',
        invalid_audio_duration:'Recording was too short or too long. Hold for 2–3 seconds.',
        iphone_wav_fallback_failed:'Safari sent unreadable MP4 audio and WAV conversion failed. Try again.',
        no_speech_detected:'No speech detected. Try again or type your command.',
        codex_busy:'Codex is processing another playback request.',
        codex_unavailable:'Codex CLI is unavailable. Quick buttons still work.',
        codex_usage_limit:response?.retryAt?
          'Codex usage limit reached. Try again at '+response.retryAt+'.':
          'Codex usage limit reached. Try again after your allowance resets.',
        codex_timeout_or_cancelled:'Codex took too long. Try the request again.',
        codex_disallowed_tool:'Codex tried an unsupported tool. Nothing was executed.',
        unsupported_voice_command:'TeslaMon supports video playback and Home Assistant lights only.',
        invalid_codex_plan:'Codex returned an invalid playback command.',
        invalid_codex_reply:'Codex could not interpret that command.',
        ha_mcp_not_called:'Codex did not complete a Home Assistant light tool call.',
        home_assistant_unavailable:'Home Assistant light service is unavailable.'
      };
      feedback(reasons[response?.code]||('Command failed: '+(response?.code||'unknown')),'warn');
    }
  }
  async function post(url,data,contentType='application/json',signal){
    const answer=await fetch(url,{
      method:'POST',credentials:'same-origin',mode:'same-origin',
      cache:'no-store',redirect:'error',signal,headers:{
        'Content-Type':contentType,
        'X-Requested-With':'XMLHttpRequest'
      },
      body:contentType==='application/json'?JSON.stringify(data):data
    });
    if(answer.status===401||answer.status===403)
      return {status:'failed',code:'signed_access_required'};
    try{
      const result=await answer.json();
      if(answer.status===503&&result?.status==='unavailable')
        return result;
      return result;
    }catch{return {status:'failed',code:'invalid_server_reply'};}
  }
  async function issue(intent,requestRevision=panelRevision,context={}){
    const owner=context.owner??null,entry=context.entry??null;
    const urlPlayback=entry!==null&&entry===urlAuraEntry&&intent.tool==='search_and_play';
    if(intent.tool==='search_and_play'&&isPrivateGeminiSession()){
      status('Video search is paused while a private Gemini Live session is active.','warn',owner);
      finishVoiceAura(owner,entry);
      return false;
    }
    if(busy){status('Wait for the current command.','warn',owner);finishVoiceAura(owner,entry);return false;}
    if(!enabled||!localPlayer.ready){status('This page player is still loading.','warn',owner);finishVoiceAura(owner,entry);return false;}
    busy=true;activeIssueVoice=Boolean(context.voice);syncPetMotion();renderSttModelState();
    const token=++generation;
    if(context.buttonAttempt)context.buttonAttempt.issueToken=token;
    const current=()=>token===generation&&!document.hidden&&
      !context.signal?.aborted&&(!context.voice||context.epoch===micEpoch)&&
      (context.voice||requestRevision===panelRevision)&&
      (typeof context.isCurrent!=='function'||context.isCurrent());
    auraStage('acting','Sending command…',{entry});
    status('Sending command…','info',owner);
    try{
      const result=await localPlayer.run(intent,{...context,isCurrent:current});
      if(!current())return false;
      // Player acceptance, including an optimistic "playing" snapshot, is
      // not proof that new video frames have appeared for this URL request.
      report(urlPlayback&&result.mediaId&&result.status==='observed'?
        {...result,status:'accepted'}:result,intent.tool,{owner,entry,fromAuraHold:context.fromAuraHold,request:context.originalRequest||''});
      dismissAfterSuccess(result,intent.tool,requestRevision);
      if(context.buttonAttempt){
        if(['observed','accepted','needs_user_gesture'].includes(result.status))
          finishNonVideoAttempt(context.buttonAttempt);
        else showCommandRetry(context.buttonAttempt,'Could not complete the command. Try again.');
      }
      // An accepted play handoff is the end of the voice task. Do not keep
      // the listening surface over a buffering or paused player.
      if(context.voice){
        if(['failed','uncertain','unsupported','offline'].includes(result.status))retainVoiceAura(owner,entry);
        else finishVoiceAura(owner,entry);
      }
      if(context.fromAuraHold&&result.status==='needs_user_gesture'&&entry===activeAuraEntry)closeAura();
      if(intent.tool==='search_and_play'&&['accepted','observed'].includes(result.status)&&result.mediaId){
        if(context.fromAuraHold&&entry===activeAuraEntry)closeAura();
        status('Video selected. Waiting for video frames…','info',owner);
        auraStage('acting','Video selected · waiting for video frames…',{entry});
        void localPlayer.observe(result.mediaId,{isCurrent:current,attempts:urlPlayback?90:12})
          .then(confirmed=>{
            if(!current())return;
            if(confirmed.status==='observed'){
              status('Video playing in this tab.','ok',owner);
              if(entry===activeAuraEntry)closeAura();
              dismissAfterSuccess(confirmed,intent.tool,requestRevision);
            }else if(confirmed.code==='playback_stream_failed'){
              status('Video stream failed to load. Try another video.','warn',owner);
              auraStage('error','Video could not start',{entry,kind:'warn'});
            }else if(confirmed.code==='playback_not_confirmed'){
              status('Video has not started after 12 seconds. Check the player.','warn',owner);
              auraStage('error','Could not confirm playback',{entry,kind:'warn'});
            }
          }).catch(()=>{
            if(current()){
              status('Could not confirm video playback.','warn',owner);
              auraStage('error','Could not confirm playback',{entry,kind:'warn'});
            }
          });
      }
      return true;
    }catch{
      if(current()){
        status('Playback failed unexpectedly. Check the player.','warn',owner);
        auraStage('error','Playback failed',{entry,kind:'warn'});
        if(context.voice)retainVoiceAura(owner,entry);
        else finishVoiceAura(owner,entry);
      }
      return false;
    }finally{
      if(token===generation){
        busy=false;activeIssueVoice=false;syncPetMotion();renderSttModelState();autoSend.flush();
      }
    }
  }
  // Explicit voice playback can use the same-tab player during a Codex outage.
  // Voice cancellation checks apply before any new player/HA dispatch.
  async function interpret(text,{allowClosed=false,signal,owner=null,entry=null,voice=false,videoOnly=false,fromAuraHold=false,buttonAttempt}={}){
    if(signal?.aborted||(voice&&isGeminiLiveActive())){finishVoiceAura(owner,entry);return false;}
    if(isPrivateGeminiSession()){
      status('Playback commands are paused while a private Gemini Live session is active.','warn',owner);
      finishVoiceAura(owner,entry);
      return false;
    }
    const request=String(text||'').trim();
    if(request.length<1||request.length>220){
      if(buttonAttempt)showCommandRetry(buttonAttempt,'Say a shorter command, or type it in the command field.');
      status('Enter a playback request under 220 characters.','warn',owner);finishVoiceAura(owner,entry);return false;
    }
    if(modelBusy||busy){
      if(buttonAttempt)showCommandRetry(buttonAttempt,'A playback request is already running. Try again.');
      status('A playback request is already running.','warn',owner);finishVoiceAura(owner,entry);return false;
    }
    modelBusy=true;activePlannerVoice=voice;syncPetMotion();renderSttModelState();
    const token=++modelGeneration,target=selected,epoch=micEpoch,requestRevision=panelRevision;
    if(buttonAttempt)buttonAttempt.modelToken=token;
    const current=()=>token===modelGeneration&&!signal?.aborted&&!isPrivateGeminiSession()&&
      (!voice||!isGeminiLiveActive())&&
      (!buttonAttempt||commandCurrent(buttonAttempt))&&target===selected&&(!voice||epoch===micEpoch)&&
      (!voice||owner===null||owner===voiceOwner)&&(!document.hidden)&&(opened||allowClosed);
    try{
      const videoPreview=buttonAttempt?parseTeslaMonVideoPreview(request):null;
      if(buttonAttempt){
        commandPreview.update(buttonAttempt,{message:'Understanding your request…',
          onRetry:()=>retryCommand(buttonAttempt),retryLabel:'Stop & retry'});
        commandPreview.startLookup(buttonAttempt,()=>{
          showCommandRetry(buttonAttempt,'The lookup timed out. Try again.');
          stopCommandWork(buttonAttempt,{resumeWake:true});
        });
        if(videoPreview?.code==='mixed_preview_request'){
          showCommandRetry(buttonAttempt,'Ask for one video or one other action at a time.');
          return false;
        }
      }
      if(voice&&!videoOnly&&(isTeslaMonAudiobookResumeCommand(request)||await window.YTStreamerAudiobooks?.matchesVoice(request))){
        if(!current())return false;
        if(buttonAttempt)acceptNonVideoRoute(buttonAttempt);
        if(input.value.trim()===request)input.value='';
        auraStage('acting','Resolving audiobook · loading chapter…',{entry});
        status('Resolving audiobook in this tab…','info',owner);
        const result=await resumeTeslaMonAudiobook(window.YTStreamerAudiobooks,request,{isCurrent:current,signal});
        if(!current())return false;
        if(result.status==='playing'){
          status('Audiobook is playing: '+result.title+' · '+result.chapter,'ok',owner);
          auraStage('complete','Audiobook is playing · '+result.chapter,{entry});
        }else if(result.status==='already-playing'){
          status('Already playing: '+result.title+' · '+result.chapter,'ok',owner);
          auraStage('complete','Already playing · '+result.chapter,{entry});
        }else if(result.status==='choice'||result.status==='unknown'){
          status(result.message,'warn',owner);
          auraStage('error',result.message,{entry,kind:'warn'});
          retainVoiceAura(owner,entry);
          return false;
        }else if(result.status==='blocked'){
          status('Tap Play · '+result.title+' · '+result.chapter+' · '+Math.floor(result.position/60)+':'+String(Math.floor(result.position%60)).padStart(2,'0'),'warn',owner);
        }else if(result.status==='cancelled'){
          status('Audiobook resume was cancelled.','warn',owner);
        }else if(result.status==='library-unavailable'){
          status('I couldn’t load the audiobook library. Tap Retry in Audiobooks.','warn',owner);
        }else{
          status('Could not resume the audiobook. Try again in Audiobooks.','warn',owner);
        }
        if(buttonAttempt)finishNonVideoAttempt(buttonAttempt);
        // Release the modal so Play or Retry in the player can take the next tap.
        if(fromAuraHold&&entry===activeAuraEntry)closeAura();
        else finishVoiceAura(owner,entry);
        return ['playing','already-playing'].includes(result.status);
      }
      if(!current())return false;
      window.YTStreamerAudiobooks?.clearVoiceChoice();
      if(videoPreview){
        if(input.value.trim()===request)input.value='';
        if(videoPreview.error){
          showCommandRetry(buttonAttempt,'Which video should I play? Try a title or creator.');
          return false;
        }
        return await resolveVideoPreview(buttonAttempt,videoPreview);
      }
      if(voice&&!videoOnly&&(!fromAuraHold||buttonAttempt)){
        const direct=interpretTeslaMon(request);
        const explicitPlay=/^(?:please\s+)?play\s+/iu.test(request.normalize('NFKC'));
        if(!direct.error&&(direct.tool!=='search_and_play'||(!buttonAttempt&&explicitPlay))){
          if(!current())return false;
          if(input.value.trim()===request)input.value='';
          if(buttonAttempt)acceptNonVideoRoute(buttonAttempt);
          return await issue(direct,requestRevision,{
            originalRequest:request,signal,owner,entry,voice,epoch,isCurrent:current,buttonAttempt,
            explicitLocalPlay:direct.tool==='search_and_play'
          });
        }
      }
      auraStage('thinking','Understanding your request…',{entry});
      status('Codex is understanding your request…','info',owner);
      const endpoint=videoOnly?'/api/teslamon/url-video-plan':'/api/teslamon/plan';
      // Busy means the planner never started this command. Retry only that
      // transient case; quota failures and device/video rejections are final.
      let result;
      for(let attempt=0;attempt<4;attempt++){
        result=await post(endpoint,{text:request,session:tabSession},'application/json',signal);
        if(!current())return false;
        if(!videoOnly||result.code!=='codex_busy'||attempt===3)break;
        auraStage('thinking','Codex is busy · retrying automatically…',{entry});
        await new Promise(resolve=>setTimeout(resolve,(attempt+1)*1000));
        if(!current())return false;
      }
      if(result.status==='ok'&&typeof result.tool==='string'&&
         (!videoOnly||['pause','resume','get_playback_state','search_and_play','request_fullscreen','exit_fullscreen'].includes(result.tool))){
        if(input.value.trim()===request)input.value='';
        if(buttonAttempt){
          if(result.tool==='search_and_play'){
            showCommandRetry(buttonAttempt,'Which video should I play? Try a title or creator.');
            return false;
          }
          acceptNonVideoRoute(buttonAttempt);
        }
        return await issue({tool:result.tool,args:result.args||{}},requestRevision,{
          originalRequest:request,signal,owner,entry,voice,epoch,isCurrent:current,buttonAttempt,fromAuraHold,
        });
      }
      if(result.status==='ha_done'){
        if(buttonAttempt)acceptNonVideoRoute(buttonAttempt);
        if(input.value.trim()===request)input.value='';
        status(result.action==='light_changed'?
          'Home Assistant light command completed.':'Home Assistant light state checked.','ok',owner);
        auraStage('complete',fromAuraHold?'Done · hold to talk':'Done · say a wake phrase',{entry});
        if(buttonAttempt)finishNonVideoAttempt(buttonAttempt);
        dismissAfterSuccess(result,'ha_done',requestRevision);
        if(voice)finishVoiceAura(owner,entry);
        return true;
      }
      if(voice&&input.value.trim()===request)input.value='';
      report(result,null,{owner,entry,request});
      if(videoOnly&&result.code==='codex_usage_limit')
        auraStage('error','Codex usage limit reached · retry after reset',{entry,kind:'warn'});
      else if(videoOnly&&result.code==='codex_busy')
        auraStage('error','Codex is still busy · retry later',{entry,kind:'warn'});
      else if(videoOnly&&(result.status==='unsupported'||result.code==='video_only_command'))
        auraStage('error','This URL only plays videos · use /ha/ for lights',{entry,kind:'warn'});
      if(voice)retainVoiceAura(owner,entry);
      if(buttonAttempt)showCommandRetry(buttonAttempt,state.textContent);
      return false;
    }catch{
      if(current()){
        if(voice&&input.value.trim()===request)input.value='';
        status('Codex is unavailable. Quick controls still work.','warn',owner);
        auraStage('error','Could not connect · try again',{entry,kind:'warn'});
        if(voice)retainVoiceAura(owner,entry);
        if(buttonAttempt)showCommandRetry(buttonAttempt,'The command could not be completed. Try again.');
      }
      return false;
    }finally{
      if(buttonAttempt)commandPreview.stopLookup(buttonAttempt);
      if(token===modelGeneration){
        modelBusy=false;activePlannerVoice=false;syncPetMotion();renderSttModelState();autoSend.flush();
      }
    }
  }
  function cancelMic({preserveWake=false}={}){
    if(!preserveWake)micEpoch++;
    commandPreview.cancel({resumeWake:!document.hidden&&!userDisabled});
    captureBinding?.targetChanged();
    if(activeTranscript){activeTranscript.abort();activeTranscript=null;localStt.cancelPending();}
    if(speech){speech.cancelled=true;try{speech.abort();}catch{}speech=null;}
  }
  function setUserDisabled(disabled,{persist=true}={}){
    if(userDisabled===disabled)return;
    userDisabled=disabled;
    if(persist){
      try{
        if(disabled)localStorage.setItem(DISABLED_KEY,'1');
        else localStorage.removeItem(DISABLED_KEY);
      }catch{/* Privacy opt-out still works for this tab without storage. */}
    }
    pet.dataset.disabled=String(disabled);
    restoreButton.hidden=!disabled;
    restorePositionForMode();
    if(disabled){
      ordinaryAutostartStopped=true;
      ordinaryAutostartEpoch++;
      ordinaryAutostartPending=false;
      ordinaryLocalStandby=false;
      ordinaryStandbyNotice='';
      startupAuraPending=false;
      autoSend.cancel();cancelPendingVoice();
      handsFree.disable(); // Stops all microphone tracks and wake detection immediately.
      closeAura();auraVoiceFlow=false;
      stopGeminiLive({resetParked:true});
      cancelMic(); // Cancels push-to-talk and pending transcription or commands.
      localStt.dispose();
      selectedSttModel=localStt.getState().selectedModelId;
      sttModelMessage='';renderSttModelState();
      collapseControls();
      status('TeslaMon is off. Tap the paw to enable.','ok');
      pet.hidden=fullscreenActive();
      if(!pet.hidden)restoreButton.focus({preventScroll:true});
    }else{
      // Restoring the panel is not consent to arm a microphone.
      pet.hidden=fullscreenActive();
      status('TeslaMon enabled.','ok');
      if(!pet.hidden)face.focus({preventScroll:true});
      void refresh();
    }
  }
  async function refresh(){
    if(userDisabled)return;
    enabled=localPlayer.ready;
    // The current document's player is the only playback target.
    selected=enabled?'this_tab':null;
    if(!enabled){
      mic.disabled=true;voiceAvailable=false;wakeToggle.disabled=true;
      handsFree.disable();
      status('This page player is loading. Refresh the page if it stays unavailable.','warn');
      updateStartupAuraStatus('Player is still loading · voice status pending');
      return;
    }
    status('Ready to control this browser tab.','ok');
    // These are optional signed server capabilities, never remote targeting.
    try{
      const result=await post('/api/teslamon/capabilities',{});
      if(userDisabled)return;
      modelLabel.hidden=true;
      modelOptIn.checked=false;
      geminiLiveEnabled=Boolean(result.geminiLiveAvailable&&geminiLiveClient);
      geminiLiveBrowserSupported=Boolean(navigator.mediaDevices?.getUserMedia&&
        (window.AudioContext||window.webkitAudioContext)&&window.WebSocket);
      // The signed endpoint advertises session choices at the top level
      // and action gates inside geminiLiveCapabilities.
      const capabilities={
        models:result.geminiLiveModels,
        defaultModel:result.geminiLiveDefaultModel,
        thinkingModels:result.geminiLiveThinkingModels,
        thinkingLevels:result.geminiLiveThinkingLevels,
        defaultThinkingLevel:result.geminiLiveDefaultThinkingLevel,
        googleSearchAvailable:geminiLiveEnabled&&result.geminiLiveGoogleSearchAvailable===true,
        privateToolsProtocol:typeof result.geminiLiveToolsAvailable==='boolean',
        privateToolsAvailable:geminiLiveEnabled&&result.geminiLiveToolsAvailable===true&&
          (result.geminiLiveCapabilities?.privateTools?.enabled??true)===true,
        lightWriteAvailable:result.geminiLiveCapabilities?.haLightWrite,
        playbackEnabled:result.geminiLiveCapabilities?.playbackEnabled,
        fullscreenEnabled:result.geminiLiveCapabilities?.fullscreenEnabled,
        browserConversationAvailable:geminiLiveEnabled&&result.geminiLiveBrowserConversationAvailable===true,
      };
      geminiCapabilities=normalizeGeminiLiveCapabilities(capabilities);
      geminiLiveClient?.setCapabilities(capabilities);
      renderGeminiSettings();
      geminiLiveSection.hidden=voiceMode!=='gemini';
      if(!geminiLiveEnabled)stopGeminiLive({resetParked:true,resetMode:true,disableStartedMic:true});
      else syncGeminiLiveUI();
      geminiCommandSttBrowserSupported=Boolean(typeof createTeslaMonGeminiCommandSttCapture==='function'&&
        navigator.mediaDevices?.getUserMedia&&
        (window.AudioContext||window.webkitAudioContext)&&window.WebSocket);
      geminiCommandSttAvailable=Boolean(result.geminiCommandSttAvailable&&geminiCommandSttBrowserSupported);
      renderVoiceMode();
      if(!geminiCommandSttAvailable&&selectedSttModel===GEMINI_STT_ID){
        selectedSttModel=localStt.getState().selectedModelId;
        sttModelMessage='';
      }
      renderSttModelState();
      const wakeSupported=Boolean(window.AudioWorkletNode&&
        (window.AudioContext||window.webkitAudioContext)&&navigator.mediaDevices?.getUserMedia);
      if(!result.codexAvailable){
        mic.disabled=true;mic.textContent='Codex unavailable';
        voiceAvailable=false;wakeToggle.disabled=true;
        if(voiceMode!=='gemini')handsFree.disable();
        renderVoiceMode();
        if(voiceMode==='gemini'&&geminiLiveEnabled&&geminiLiveBrowserSupported&&wakeSupported){
          void maybeStartOrdinaryLocalStandby({authenticated:result?.status==='ok',wakeSupported});
        }
        status('Codex CLI is unavailable. Quick controls still work.','warn');
        updateStartupAuraStatus('Codex unavailable · voice disabled',{error:true});
        return;
      }
      const localSupported=Boolean(globalThis.Worker&&globalThis.WebAssembly&&
        (window.AudioContext||window.webkitAudioContext)&&
        navigator.mediaDevices?.getUserMedia&&window.MediaRecorder);
      if(localSupported){
        setupRecorder();
        voiceAvailable=speechMode==='local';
        wakeToggle.disabled=!voiceAvailable||!wakeSupported;
        if(!voiceAvailable)
          updateStartupAuraStatus('Local voice unavailable · type commands',{error:true});
        else if(!wakeSupported&&!handsFree.enabled)
          updateWakeUI({state:'error',message:'Hands-free wake detection unsupported in this browser'});
        else if(handsFree.enabled){
          if(!commandPreview.active&&aura.phase==='standby')
            updateStartupAuraStatus(handsFree.state==='starting'?'Preparing mic · hold to talk':auraHoldHint);
        }else if(!commandPreview.active&&aura.phase==='standby')updateStartupAuraStatus(auraHoldHint);
        renderVoiceMode();
        if(wakeSupported){
          void maybeStartOrdinaryLocalStandby({authenticated:result?.status==='ok',wakeSupported});
        }
      }else{
        mic.disabled=true;mic.textContent='Local voice unavailable';
        voiceAvailable=false;wakeToggle.disabled=true;handsFree.disable();
        status('Local voice needs a microphone, MediaRecorder, Web Audio, Workers and WebAssembly. Type commands instead.','warn');
        updateStartupAuraStatus('Local voice unavailable · type commands',{error:true});
      }
    }catch{
      modelLabel.hidden=true;
      modelOptIn.checked=false;
      geminiLiveEnabled=false;
      geminiCapabilities=normalizeGeminiLiveCapabilities();
      geminiLiveClient?.setCapabilities({});
      geminiLiveSection.hidden=true;
      stopGeminiLive({resetParked:true,resetMode:true,disableStartedMic:true});
      geminiCommandSttAvailable=false;
      if(selectedSttModel===GEMINI_STT_ID){
        selectedSttModel=localStt.getState().selectedModelId;
        sttModelMessage='';
      }
      renderSttModelState();
      mic.disabled=true;mic.textContent='Voice unavailable';
      voiceAvailable=false;wakeToggle.disabled=true;handsFree.disable();
      status('Could not verify the authenticated command planner. Type commands instead.','warn');
      updateStartupAuraStatus('Could not verify voice · type commands',{error:true});
    }
  }
  // Hold-to-talk and Hey Jarvis command clips share the same guarded command
  // pipeline: browser-local STT by default, or explicit opt-in Gemini cloud STT.
  // Only one finalized transcript enters the signed Codex planner.
  async function processCapturedAudio(blob,{allowClosed=false,signal,invocationId,isCurrent,buttonAttempt}={}){
    const isGeminiResult=Boolean(blob&&typeof blob==='object'&&blob.provider==='gemini');
    const owner=invocationId??null;
    const entry=buttonAttempt?.entry??(owner!==null?voiceAuraEntry:null);
    if(!localPlayer.ready||signal?.aborted){
      if(!signal?.aborted)finishVoiceAura(owner,entry);
      return;
    }
    const before=selected,epoch=micEpoch;
    const currentController=new AbortController();
    if(activeTranscript){
      status('Wait for the previous voice command to finish.','warn',owner);
      finishVoiceAura(owner,entry);
      return;
    }
    activeTranscript=currentController;
    if(buttonAttempt)buttonAttempt.transcription=currentController;
    renderSttModelState();
    const externalAbort=()=>currentController.abort();
    signal?.addEventListener('abort',externalAbort,{once:true});
    if(signal?.aborted)currentController.abort();
    const current=()=>!currentController.signal.aborted&&!isGeminiLiveActive()&&
      before===selected&&epoch===micEpoch&&(opened||allowClosed)&&
      (owner===null||owner===voiceOwner)&&
      (typeof isCurrent!=='function'||isCurrent());
    let elapsedTimer=null;
    const clearElapsed=()=>{clearInterval(elapsedTimer);elapsedTimer=null;};
    const onPhase=step=>{
      if(!current())return;
      clearElapsed();
      status(step.message||'Preparing local transcription…','info',owner);
      sttModelMessage=step.message||'';renderSttModelState(sttModelMessage);
      if(buttonAttempt)commandPreview.update(buttonAttempt,{message:
        step.phase==='transcribing'?'Transcribing locally…':step.message||'Preparing local transcription…'});
      else auraStage('transcribing','Understanding your request…',{entry});
      if(step.phase==='transcribing'){
        const started=Date.now();
        const tick=()=>{if(current())
          status('Transcribing this recording locally · '+Math.floor((Date.now()-started)/1000)+'s · Model already loaded.','info',owner);};
        tick();elapsedTimer=setInterval(tick,1000);
      }
    };
    try{
      if(!current())return;
      let result;
      if(isGeminiResult){
        if(blob.error)throw blob.error;
        result={text:String(blob.text||'').trim()};
      }else{
        await handsFree.waitForDetectorRelease();
        if(!current())return;
        result=await localStt.transcribe(blob,{signal:currentController.signal,onPhase,onInterim:text=>{
          if(buttonAttempt&&current()&&typeof text==='string'&&text.trim())
            commandPreview.update(buttonAttempt,{transcript:text});
        }});
      }
      clearElapsed();
      if(!current())return;
      sttModelMessage=isGeminiResult
        ? `${GEMINI_STT_LABEL}.`
        : `${localStt.getState().selectedModel.label} finished. Audio stayed in this browser.`;
      // Explicit native dictation or typing during a wake has priority.
      if(!buttonAttempt&&allowClosed&&(wakeInputChanged||wakeHandled)){
        finishVoiceAura(owner,entry);
        return;
      }
      if(buttonAttempt&&result.text)commandPreview.update(buttonAttempt,{transcript:result.text});
      if(!result.text){
        if(buttonAttempt){showCommandRetry(buttonAttempt,'No words recognized. Tap Retry or type a command.');return;}
        status('No words recognized. Try speaking closer, or type a command.','warn',owner);
        auraStage('error',"I didn't catch that. Hold to try again.",{entry,kind:'warn'});
        retainVoiceAura(owner,entry);
        return;
      }
      const command=stripTeslaMonWakePhrasePrefix(result.text);
      if(!command){
        if(buttonAttempt){showCommandRetry(buttonAttempt,'Say what you would like me to do, then try again.');return;}
        status('Say a command after the wake phrase.','warn',owner);
        auraStage('error','Say what you would like me to do, then hold to try again.',{entry,kind:'warn'});
        retainVoiceAura(owner,entry);
        return;
      }
      autoSend.cancel(); // Only the earlier typed timer; voice uses its own owner.
      if(buttonAttempt&&entry!==null){
        await interpret(command,{allowClosed:true,entry,voice:true,fromAuraHold:true,signal,buttonAttempt});
        return;
      }
      input.value=command;
      if(buttonAttempt){
        commandPreview.update(buttonAttempt,{message:'Sending in 2 seconds. Edit the command to change it.'});
      }else{
        auraStage('transcribing','“'+command.slice(0,110)+'”',{entry});
        status('Heard “'+command.slice(0,100)+'” · Sending after 2 seconds without edits.','ok',owner);
      }
      const scheduled=await scheduleVoiceCommand(command,{signal:currentController.signal,isCurrent:current,owner,entry,buttonAttempt});
      if(!scheduled)finishVoiceAura(owner,entry);
    }catch(error){
      if(current()&&(buttonAttempt||!wakeInputChanged)&&error?.name!=='AbortError'){
        const fallback=String(error?.message||(isGeminiResult?'Gemini transcription failed.':'Local voice unavailable')).slice(0,170);
        const exhausted=!isGeminiResult&&/out of memory|memory access out of bounds|cannot allocate/i.test(fallback);
        const detail=exhausted
          ? 'This browser ran out of memory. Local voice stopped. Try Whisper Tiny or type a command.'
          : isGeminiResult&&typeof formatGeminiCommandSttError==='function'
            ? formatGeminiCommandSttError(error?.code,fallback) : fallback;
        if(exhausted)handsFree.disable(detail);
        sttModelMessage=isGeminiResult
          ? detail
          : `${localStt.getState().selectedModel.label} could not finish loading or transcribing: ${detail}`;
        renderSttModelState(sttModelMessage);
        status(detail+' You can still type commands.','warn',owner);
        if(buttonAttempt){showCommandRetry(buttonAttempt,isGeminiResult||exhausted?detail:'Local transcription failed. Try again or type a command.');return;}
        auraStage('error',isGeminiResult||exhausted?detail:'I could not understand that. Hold to try again.',{entry,kind:'warn'});
        retainVoiceAura(owner,entry);
      }
    }finally{
      clearElapsed();
      signal?.removeEventListener('abort',externalAbort);
      if(activeTranscript===currentController){
        activeTranscript=null;
        if(!isGeminiResult)localStt.dispose();
      }
      renderSttModelState();
    }
  }
  function commandCurrent(attempt){
    return (attempt.privateConfirmed===true||!isPrivateGeminiSession())&&commandPreview.current(attempt)&&
      (!attempt.geminiSessionCurrent||attempt.geminiSessionCurrent())&&
      (!attempt.watchPlayback||attempt.playbackRevision===playbackRevision());
  }
  function stopCommandWork(attempt,{resumeWake}){
    attempt.silenceMonitor?.stop();
    if(attempt.capturePending){
      attempt.capturePending=false;
      (attempt.capture||manualCapture)?.cancel();
    }
    if(attempt.transcription&&activeTranscript===attempt.transcription){
      activeTranscript.abort();
      activeTranscript=null;
      localStt.cancelPending();
    }
    if(attempt.modelToken===modelGeneration&&activePlannerVoice){
      modelGeneration++;
      modelBusy=false;
      activePlannerVoice=false;
    }
    if(attempt.issueToken===generation&&activeIssueVoice){
      generation++;
      busy=false;
      activeIssueVoice=false;
    }
    if(resumeWake&&handsFree.suspended&&!document.hidden&&!userDisabled)handsFree.resume();
    syncPetMotion();
    renderSttModelState();
  }
  function showCommandRetry(attempt,message){
    commandPreview.stopLookup(attempt);
    commandPreview.update(attempt,{message,seconds:null,onPlay:null,
      onShowAlternates:null,onBackToChat:null,choices:null,
      onRetry:()=>retryCommand(attempt),retryLabel:'Retry'});
    if(attempt.entry!==null){
      aura.setPhase('error',{entry:attempt.entry});
      aura.setStatus('',{entry:attempt.entry});
    }
  }
  function finishNonVideoAttempt(attempt){
    if(!commandPreview.owns(attempt))return;
    attempt.preserveAuraStatus=true;
    commandPreview.cancel();
  }
  function acceptNonVideoRoute(attempt){
    attempt.watchPlayback=false;
    commandPreview.stopLookup(attempt);
    commandPreview.update(attempt,{message:'',onRetry:null,onShowAlternates:null,onBackToChat:null,choices:null});
  }
  function dismissGeminiVideoChoices(attempt){
    if(!commandPreview.current(attempt)||typeof attempt.geminiSessionCurrent!=='function'||!attempt.geminiSessionCurrent())return false;
    if(!Array.isArray(attempt.view?.choices)||!attempt.view.choices.length)return false;
    commandPreview.cancel();
    return true;
  }
  function selectGeminiVideoChoiceByOrdinal(attempt,index,turn){
    if(!Number.isInteger(index)||index<0||index>=3)return false;
    if(!turn||turn.privateTools===true||isPrivateGeminiSession()||attempt.privateConfirmed===true)return false;
    if(typeof attempt.geminiSessionCurrent!=='function'||!commandCurrent(attempt))return false;
    if(!attempt.geminiSessionId||attempt.geminiSessionId!==turn.sessionId)return false;
    if(attempt.choicesVerified!==true||attempt.view?.unverified===true)return false;
    const choices=attempt.view?.choices;
    if(!Array.isArray(choices)||index>=choices.length)return false;
    const choice=choices[index];
    if(typeof choice?.onSelect!=='function')return false;
    choice.onSelect();
    return true;
  }
  async function beginGeminiPlaybackPreview(
    {intent,searchOnly},
    isSessionCurrent,
    transcript,
    {privateConfirmed=false,signal:bridgeSignal=null,turnId=null,sessionId=null}={}
  ){
    if(!localPlayer.ready)return {status:'failed',code:'player_unavailable'};
    if(busy||modelBusy||isLegacyVoiceCommandActive())return {status:'failed',code:'player_busy'};
    if((!privateConfirmed&&isPrivateGeminiSession())||!isSessionCurrent()||bridgeSignal?.aborted){
      return {status:'cancelled',code:'cancelled'};
    }
    const entry=aura.active?activeAuraEntry:
      !opened?openAura({phase:'thinking',fromWake:true}):null;
    if(entry===null){
      pet.hidden=false;
      if(!opened){
        opened=true;
        panel.hidden=false;
        panel.scrollTop=0;
        face.setAttribute('aria-expanded','true');
      }
      alignPanel();
    }
    autoSend.cancel();
    const attempt=commandPreview.begin({entry,panelRevision,playbackRevision:playbackRevision(),
      watchPlayback:true,geminiSessionCurrent:isSessionCurrent,geminiSessionId:sessionId,geminiTurnId:turnId,searchOnly,
      privateConfirmed:privateConfirmed===true,choicesVerified:false});
    commandPreview.update(attempt,{transcript});
    let timedOut=false;
    const onBridgeAbort=()=>{if(commandPreview.owns(attempt))commandPreview.cancel();};
    if(bridgeSignal){
      if(bridgeSignal.aborted)onBridgeAbort();
      else bridgeSignal.addEventListener('abort',onBridgeAbort,{once:true});
    }
    commandPreview.startLookup(attempt,()=>{
      timedOut=true;
      showCommandRetry(attempt,'The lookup timed out. Try again.');
    });
    try{
      const outcome=await resolveVideoPreview(attempt,intent,{detailed:true,allowUnverifiedChoices:true});
      if(timedOut)return {status:'failed',code:'lookup_timeout'};
      return outcome;
    }finally{
      bridgeSignal?.removeEventListener?.('abort',onBridgeAbort);
    }
  }
  async function resolveVideoPreview(attempt,intent,{detailed=false,allowUnverifiedChoices=false}={}){
    if(!commandCurrent(attempt))return detailed?{status:'cancelled',code:'cancelled'}:false;
    const {entry,signal}=attempt;
    if(entry!==null){
      aura.setPhase('thinking',{entry});
      aura.setStatus('',{entry});
    }
    const retry=()=>retryCommand(attempt);
    commandPreview.update(attempt,{message:'Looking for a video…',onRetry:retry});
    const isCurrent=()=>commandCurrent(attempt);
    const result=await localPlayer.resolvePreview(intent,{
      signal,isCurrent,playbackRevision:attempt.playbackRevision,
      allowUnverifiedChoices,
    });
    if(!isCurrent())return detailed?{status:'cancelled',code:'cancelled'}:false;
    if(result.status!=='resolved'){
      const message={
        preview_no_results:'I found no videos for that request. Try another title or creator.',
        preview_no_eligible_results:'I found no playable videos for that request. Try another title or creator.',
        preview_no_relevant_results:'The results did not match your request. Try a more specific title or creator.',
        preview_search_failed:'Video search failed. Try again.',
      }[result.code]||'I could not find a playable match. Try another title or creator.';
      showCommandRetry(attempt,message);
      if(!detailed)return false;
      const noResults=['preview_no_results','preview_no_eligible_results','preview_no_relevant_results'].includes(result.code);
      return {
        status:noResults?'no_results':'failed',
        code:result.code||'preview_search_failed',
        ...(noResults?{query:intent.args.query}:{}),
      };
    }
    const candidates=Array.isArray(result.candidates)&&result.candidates.length?result.candidates:[result.preview].filter(Boolean);
    const commitSelected=selected=>{
      if(!isCurrent()){
        if(commandPreview.owns(attempt))commandPreview.cancel();
        return;
      }
      void startPreviewPlayback(attempt,selected);
    };
    attempt.choicesVerified=result.unverified!==true;
    const onBackToChat=attempt.geminiSessionCurrent?()=>dismissGeminiVideoChoices(attempt):null;
    if(!attempt.searchOnly&&result.autoPlay&&result.preview){
      const alternates=candidates.slice(1);
      commandPreview.offer(attempt,result.preview,commitSelected,retry,{alternates,onBackToChat});
      if(!detailed)return true;
      return {
        status:'candidate_ready',
        title:result.preview.title,
        creator:result.preview.creator,
        countdownSeconds:5,
        alternatesCount:alternates.length,
      };
    }
    commandPreview.offerChoices(attempt,candidates,commitSelected,retry,{unverified:result.unverified,onBackToChat});
    if(!detailed)return true;
    return {
      status:'choices_ready',
      candidates:candidates.slice(0,3).map(item=>({title:item.title,creator:item.creator})),
    };
  }
  async function startPreviewPlayback(attempt,preview,{tap=false}={}){
    const {entry,signal}=attempt;
    const isCurrent=()=>commandCurrent(attempt);
    const mediaId=preview.media_id;
    if(tap){
      if(attempt.tapPending)return;
      attempt.tapPending=true;
    }
    try{
      if(!isCurrent())return;
      if(entry!==null)aura.setPhase('acting',{entry});
      const askForTap=()=>{
        const play=()=>{
          if(attempt.view.onPlay===play)void startPreviewPlayback(attempt,preview,{tap:true});
        };
        commandPreview.update(attempt,{message:'Playback needs a tap.',playLabel:'Tap Play',
          onPlay:play});
      };
      if(tap&&playerState()?.media_id!==mediaId){
        showCommandRetry(attempt,'That video is no longer selected. Try again.');
        return;
      }
      commandPreview.update(attempt,{message:'Waiting for playback…',onPlay:null});
      const result=tap?await globalThis.YTStreamerMediaAgent.execute('resume_preview',{media_id:mediaId},{
        signal,expectedPlaybackRevision:attempt.playbackRevision,userGesture:true,
      }):await localPlayer.commitPreview(preview,{signal,isCurrent,expectedPlaybackRevision:attempt.playbackRevision});
      if(!isCurrent())return;
      if(result.status==='needs_user_gesture'){askForTap();return;}
      if(!['accepted','observed','completed','playing','buffering'].includes(result.status)){
        showCommandRetry(attempt,'Video could not start. Try again.');
        return;
      }
      const confirmed=await localPlayer.observe(mediaId,{isCurrent,signal,preview:true,
        onBufferingChange:buffering=>{
          if(isCurrent())commandPreview.update(attempt,{message:buffering?'Buffering…':'Waiting for playback…'});
        }});
      if(!isCurrent())return;
      const live=playerState();
      if(confirmed.status==='observed'&&live?.media_id===mediaId){
        const requestRevision=attempt.panelRevision;
        const revision=attempt.playbackRevision;
        commandPreview.cancel();
        status('Video playing in this tab.','ok');
        if(entry!==null&&entry===activeAuraEntry)closeAura();
        else dismissAfterSuccess(confirmed,'search_and_play',requestRevision);
        // The attempt still owns this selection. Expand only after observing
        // playback, never while retrying, cancelled, or superseded.
        const fullscreen=globalThis.YTStreamerTeslaMonFullscreen;
        if(!commandPreview.active&&playbackRevision()===revision&&playerState()?.media_id===mediaId&&
           fullscreen?.kind?.()==='none')previewExpandedPlayer=fullscreen.expandAfterPlayback?.()===true;
      }else if(live?.media_id===mediaId&&(
        confirmed.status==='needs_user_gesture'||live.playback_phase==='needs_user_gesture')){
        askForTap();
      }else showCommandRetry(attempt,'Could not confirm playback. Try again or check the player.');
    }catch{
      if(isCurrent())showCommandRetry(attempt,'Video could not start. Try again.');
    }finally{
      if(tap)attempt.tapPending=false;
    }
  }
  function requestManualMic(constraints){
    if(isGeminiLiveActive())
      throw new Error('Gemini Live is active');
    if(handsFree.enabled&&!handsFree.suspend()&&!handsFree.suspended)
      throw new Error('Hands-free command is active');
    return navigator.mediaDevices.getUserMedia(constraints);
  }
  function handleManualRecording(capture,stream){
    const attempt=commandPreview.active;
    if(!attempt?.oneShot||attempt.capture!==capture||!commandCurrent(attempt))return;
    const monitor=attempt.silenceMonitor=createTeslaMonSilenceMonitor({stream,
      onSpeechEnd:()=>{if(commandCurrent(attempt))capture.release();},
      onNoSpeech:()=>{
        if(!commandCurrent(attempt))return;
        attempt.capturePending=false;
        monitor.stop();
        capture.cancel();
        showCommandRetry(attempt,'No speech detected. Tap Retry or type a command.');
        if(handsFree.suspended)handsFree.resume();
      },
    });
    void monitor.start().then(started=>{
      if(!started&&commandCurrent(attempt)&&attempt.capturePending){
        attempt.capturePending=false;
        capture.cancel();
        showCommandRetry(attempt,'Tap and hold the microphone or type a command.');
        if(handsFree.suspended)handsFree.resume();
      }
    });
  }
  function handleManualState(capture,{state:phase,detail},{isGemini=false}={}){
    const other=capture===manualCapture?geminiManualCapture:manualCapture;
    captureActive=['requesting','recording','stopping'].includes(phase)||
      ['requesting','recording','stopping'].includes(other?.state);
    const attempt=commandPreview.active;
    renderSttModelState();
    if(!attempt?.capturePending||attempt.capture!==capture||!commandCurrent(attempt))return;
    const {entry,oneShot}=attempt;
    if(phase==='requesting'){
      window.YTStreamerAudiobooks?.pauseForVoice();
      commandPreview.update(attempt,{message:isGemini?'Connecting to Gemini transcription…':'Requesting microphone…'});
    }else if(phase==='recording'){
      if(entry!==null)aura.setPhase('listening',{entry});
      commandPreview.update(attempt,{message:isGemini
        ?(oneShot?'Listening (Gemini cloud)…':'Recording (Gemini cloud) · release to send')
        :(oneShot?'Listening…':'Recording · release to send')});
    }else if(phase==='stopping'){
      attempt.released=true;
      attempt.silenceMonitor?.stop();
      if(entry!==null)aura.setPhase('transcribing',{entry});
      commandPreview.update(attempt,{message:isGemini?'Finalizing Gemini transcription…':'Finishing recording…'});
    }else if(['empty','cancelled','error'].includes(phase)){
      attempt.capturePending=false;
      attempt.silenceMonitor?.stop();
      const denied=detail?.code==='mic_denied'||detail?.name==='NotAllowedError'||detail?.name==='SecurityError';
      let retryMessage;
      if(denied){
        retryMessage='Microphone access was blocked. Check permissions, then tap the microphone or type a command.';
      }else if(isGemini&&phase==='error'){
        const fallback=detail?.message||'Gemini transcription failed.';
        retryMessage=typeof formatGeminiCommandSttError==='function'
          ? formatGeminiCommandSttError(detail?.code,fallback)
          : fallback;
        sttModelMessage=retryMessage;
        renderSttModelState(sttModelMessage);
        status(retryMessage,'warn');
      }else{
        retryMessage='No recording to send. Tap the microphone or type a command.';
      }
      showCommandRetry(attempt,retryMessage);
      if(handsFree.suspended)handsFree.resume();
    }
  }
  function ensureGeminiManualCapture(){
    if(geminiManualCapture||!geminiCommandSttBrowserSupported||typeof createTeslaMonGeminiCommandSttCapture!=='function')
      return geminiManualCapture;
    const capture=geminiManualCapture=createTeslaMonGeminiCommandSttCapture({
      getUserMedia:requestManualMic,
      fetchImpl:(url,init)=>fetch(url,init),
      WebSocketImpl:window.WebSocket,
      AudioContextImpl:window.AudioContext||window.webkitAudioContext,
      AudioWorkletNodeImpl:window.AudioWorkletNode,
      locationObj:location,
      timers:{setTimeout,clearTimeout},
      onRecording:stream=>handleManualRecording(capture,stream),
      onState:info=>handleManualState(capture,info,{isGemini:true}),
      onInterim:text=>{
        const attempt=commandPreview.active;
        if(!attempt?.capturePending||attempt.capture!==capture||attempt.transcriptConsumed||!commandCurrent(attempt))return;
        const preview=typeof text==='string'?text.trim():'';
        if(!preview)return;
        commandPreview.update(attempt,{transcript:preview});
      },
      onTranscript:transcript=>{
        const attempt=commandPreview.active;
        if(!attempt?.capturePending||attempt.capture!==capture||attempt.transcriptConsumed||!attempt.released||!commandCurrent(attempt))return;
        attempt.capturePending=false;
        attempt.transcriptConsumed=true;
        const payload={
          provider:'gemini',
          text:typeof transcript?.text==='string'?transcript.text.trim():'',
          model:transcript?.model||GEMINI_STT_ID,
        };
        void processCapturedAudio(payload,{allowClosed:attempt.entry!==null,signal:attempt.signal,
          isCurrent:()=>commandCurrent(attempt),buttonAttempt:attempt}).finally(()=>{
          if(commandPreview.owns(attempt)&&handsFree.suspended)handsFree.resume();
        });
      },
    });
    return geminiManualCapture;
  }
  function getManualCapture(){
    return isGeminiCommandSttSelected()?ensureGeminiManualCapture():manualCapture;
  }
  function startCommandCapture(entry,{oneShot=false}={}){
    const previous=commandPreview.active;
    if(voiceMode!=='local'||document.hidden||userDisabled||(entry!==null&&entry!==activeAuraEntry)||
       (entry===null&&(!opened||pet.hidden)))return false;
    const activeCapture=getManualCapture();
    if(!voiceAvailable||!activeCapture||!localPlayer.ready||
       ['starting','preparing','recording','processing'].includes(handsFree.state)||
       isGeminiLiveActive()){
      if(previous)showCommandRetry(previous,'Microphone unavailable. Tap the microphone or type a command.');
      else if(entry!==null)auraStage('error','Microphone unavailable · try again',{entry,kind:'warn'});
      return false;
    }
    if(captureActive||(!previous&&(activeTranscript||pendingVoice||busy||modelBusy)))return false;
    autoSend.cancel();
    const attempt=commandPreview.begin({entry,oneShot,released:oneShot,
      capturePending:true,capture:activeCapture,panelRevision,playbackRevision:playbackRevision(),watchPlayback:true});
    if(entry!==null)auraStage('preparing','',{entry});
    void activeCapture.start({submitAtDurationLimit:false}).then(started=>{
      if(!started&&attempt.capturePending&&commandPreview.current(attempt)){
        attempt.capturePending=false;
        showCommandRetry(attempt,'Could not start the microphone. Tap the microphone or type a command.');
        if(handsFree.suspended)handsFree.resume();
      }
    });
    return true;
  }
  function retryCommand(attempt){
    if(!commandPreview.owns(attempt))return;
    if(attempt.geminiSessionCurrent){
      const entry=attempt.entry;
      commandPreview.cancel();
      if(entry===null)status('Tap Talk to try another video request.','info');
      else auraStage('standby','Tap Talk to try another video request.',{entry});
      return;
    }
    if(!startCommandCapture(attempt.entry,{oneShot:true})&&commandPreview.owns(attempt)){
      // A timed-out attempt has an aborted signal, but its explicit Retry is
      // still valid while the original presentation is visible.
      status('Tap the microphone or type a command.','warn');
    }
  }
  function startAuraHold(entry,event){
    if(voiceMode==='gemini')startDirectGemini(false,event);
    else startCommandCapture(entry);
  }
  function releaseCommandHold(entry){
    const attempt=commandPreview.active;
    if(!attempt||attempt.entry!==entry||attempt.released||!attempt.capturePending)return;
    attempt.released=true;
    (attempt.capture||manualCapture)?.release();
  }
  function releaseAuraHold(entry){
    if(voiceMode==='gemini')geminiLiveClient?.release();
    else releaseCommandHold(entry);
  }
  function setupRecorder(){
    if(speechMode==='local')return;
    if(speech){speech.cancelled=true;try{speech.abort();}catch{}speech=null;}
    speechMode='local';
    if(!navigator.mediaDevices?.getUserMedia||!window.MediaRecorder){
      speechMode=null;mic.disabled=true;mic.textContent='Voice unavailable';
      status('Microphone capture is unsupported here. Use typed commands.','warn');return;
    }
    mic.disabled=false;mic.textContent='Hold to talk';
    const capture=manualCapture=createTeslaMonCapture({
      getUserMedia:requestManualMic,
      MediaRecorder:window.MediaRecorder,
      onRecording:stream=>handleManualRecording(capture,stream),
      onState:info=>handleManualState(capture,info,{isGemini:false}),
      onAudio:blob=>{
        const attempt=commandPreview.active;
        if(!attempt?.capturePending||attempt.capture!==capture||!attempt.released||!commandCurrent(attempt))return;
        attempt.capturePending=false;
        commandPreview.update(attempt,{message:'Preparing local transcription…'});
        void processCapturedAudio(blob,{allowClosed:attempt.entry!==null,signal:attempt.signal,
          isCurrent:()=>commandCurrent(attempt),buttonAttempt:attempt}).finally(()=>{
          if(commandPreview.owns(attempt)&&handsFree.suspended)handsFree.resume();
        });
      },
    });
    captureBinding?.dispose();
    captureBinding=bindTeslaMonCaptureButton({button:mic,document,window,capture:{
      start:()=>startCommandCapture(null),
      release:()=>releaseCommandHold(null),
      cancel:()=>{if(commandPreview.active?.entry===null)commandPreview.cancel();},
      targetChanged:()=>{manualCapture?.targetChanged();geminiManualCapture?.targetChanged();},
      dispose:()=>{manualCapture?.dispose();geminiManualCapture?.dispose();},
    }});
  }
  function safeInsets(){
    const css=getComputedStyle(pet);
    return Object.fromEntries(['top','right','bottom','left'].map(side=>
      [side,parseFloat(css.getPropertyValue('--tm-safe-'+side))||0]));
  }
  function alignPanel(){
    if(panel.hidden||pet.hidden)return;
    const safe=safeInsets();
    const bounds=pet.getBoundingClientRect();
    const viewport=window.visualViewport;
    const left=(viewport?.offsetLeft??0)+safe.left+8;
    const top=(viewport?.offsetTop??0)+safe.top+8;
    const right=(viewport?.offsetLeft??0)+(viewport?.width??innerWidth)-safe.right-8;
    const bottom=(viewport?.offsetTop??0)+(viewport?.height??innerHeight)-safe.bottom-8;
    panel.style.maxWidth=Math.max(0,right-left)+'px';
    const width=panel.getBoundingClientRect().width;
    const panelLeft=Math.max(left,Math.min(right,bounds.right)-width);
    panel.style.left=(panelLeft-bounds.left)+'px';
    panel.style.right='auto';
    const aboveBottom=Math.min(bottom,bounds.top-8);
    const belowTop=Math.max(top,bounds.bottom+8);
    const above=Math.max(0,aboveBottom-top);
    const below=Math.max(0,bottom-belowTop);
    if(below>above){
      panel.style.top=(belowTop-bounds.top)+'px';panel.style.bottom='auto';
    }else{
      panel.style.top='auto';panel.style.bottom=(bounds.bottom-aboveBottom)+'px';
    }
    panel.style.maxHeight=Math.min(650,Math.max(above,below))+'px';
  }
  let panelFrame=null;
  function schedulePanelAlignment(){
    if(panelFrame!==null||panel.hidden)return;
    panelFrame=requestAnimationFrame(()=>{
      panelFrame=null;
      alignPanel();
    });
  }
  function setPosition(x,y){
    const safe=safeInsets();
    pet.style.left=Math.max(safe.left+8,Math.min(innerWidth-safe.right-pet.offsetWidth-8,x))+'px';
    pet.style.top=Math.max(safe.top+8,Math.min(innerHeight-safe.bottom-pet.offsetHeight-8,y))+'px';
    pet.style.right='auto';pet.style.bottom='auto';
    alignPanel();
  }
  function savePosition(){
    const key=userDisabled?PAW_KEY:KEY;
    try{localStorage.setItem(key,JSON.stringify({x:pet.offsetLeft,y:pet.offsetTop}));}catch{}
  }
  function restorePositionForMode(){
    // The dog and the disabled paw each remember their own positions.
    // Without a saved paw position, CSS pins its compact button bottom-right.
    pet.style.left='';pet.style.top='';pet.style.right='';pet.style.bottom='';
    try{
      const key=userDisabled?PAW_KEY:KEY;
      const old=JSON.parse(localStorage.getItem(key)||'null');
      if(Number.isFinite(old?.x)&&Number.isFinite(old?.y)){
        setPosition(old.x,old.y);
        return;
      }
    }catch{}
    alignPanel();
  }
  function moveWithArrow(event){
    const direction={ArrowLeft:[-1,0],ArrowRight:[1,0],ArrowUp:[0,-1],ArrowDown:[0,1]}[event.key];
    if(!direction)return;
    event.preventDefault();
    const step=event.shiftKey?4:20;
    setPosition(pet.offsetLeft+direction[0]*step,pet.offsetTop+direction[1]*step);
    savePosition();
  }
  handle.addEventListener('keydown',moveWithArrow);
  restoreButton.addEventListener('keydown',moveWithArrow);
  let suppressRestoreClick=false;
  function makeDraggable(button,{suppressClick=false}={}){
    let drag=null;
    button.addEventListener('pointerdown',event=>{
      if(event.button!==0)return;
      const bounds=pet.getBoundingClientRect();
      drag={id:event.pointerId,startX:event.clientX,startY:event.clientY,
        dx:event.clientX-bounds.left,dy:event.clientY-bounds.top,moved:false};
      try{button.setPointerCapture(event.pointerId);}catch{}
    });
    button.addEventListener('pointermove',event=>{
      if(!drag||drag.id!==event.pointerId)return;
      if(Math.hypot(event.clientX-drag.startX,event.clientY-drag.startY)>=8)
        drag.moved=true;
      if(drag.moved)setPosition(event.clientX-drag.dx,event.clientY-drag.dy);
    });
    button.addEventListener('pointerup',event=>{
      if(!drag||drag.id!==event.pointerId)return;
      const moved=drag.moved;
      drag=null;
      if(!moved){
        if(suppressClick&&event.pointerType==='touch'){
          // Some embedded Chromium builds dispatch pointerup but omit the
          // subsequent synthetic click. A finger tap must still restore.
          event.preventDefault();
          suppressRestoreClick=true;
          setTimeout(()=>{suppressRestoreClick=false;},450);
          reactivateTeslaMon();
        }
        return;
      }
      savePosition();
      if(suppressClick){
        // Browser-generated click following a drag must not reactivate TeslaMon.
        suppressRestoreClick=true;
        setTimeout(()=>{suppressRestoreClick=false;},450);
      }
    });
    button.addEventListener('pointercancel',()=>{
      if(drag?.moved)savePosition();
      drag=null;
    });
  }
  makeDraggable(handle);
  makeDraggable(restoreButton,{suppressClick:true});
  restorePositionForMode();
  window.addEventListener('resize',()=>{
    if(pet.style.left)setPosition(pet.offsetLeft,pet.offsetTop);
    schedulePanelAlignment();
  });
  // Browser chrome, the keyboard and rotation can update the visible viewport
  // separately from the layout viewport. Re-measure after those changes.
  window.visualViewport?.addEventListener('resize',schedulePanelAlignment);
  window.visualViewport?.addEventListener('scroll',schedulePanelAlignment);
  if(typeof ResizeObserver==='function'){
    const panelResize=new ResizeObserver(schedulePanelAlignment);
    panelResize.observe(pet);
    panelResize.observe(panel);
  }
  auraToggle.addEventListener('change',()=>setAuraEnabled(auraToggle.checked));
  auraPreview.addEventListener('click',()=>{
    if(!auraEnabled||userDisabled)return;
    panelRevision++;
    collapseControls();
    openAura({phase:'standby',message:'Preview · double-tap to dismiss',preview:true});
  });
  disableButton.addEventListener('click',()=>{
    panelRevision++;
    setUserDisabled(true);
  });
  function reactivateTeslaMon(){
    panelRevision++;
    setUserDisabled(false);
  }
  restoreButton.addEventListener('click',event=>{
    if(suppressRestoreClick){suppressRestoreClick=false;event.preventDefault();return;}
    reactivateTeslaMon();
  });
  face.addEventListener('click',()=>{
    panelRevision++;
    if(opened){collapseControls();stopGeminiLive({resetMode:true,disableStartedMic:true});cancelMic({preserveWake:true});}
    else {showPet({focus:true});void refresh();}
  });
  $('#tmClose').addEventListener('click',()=>{
    panelRevision++;
    collapseControls({focusFace:true});stopGeminiLive({resetMode:true,disableStartedMic:true});cancelMic({preserveWake:true});
  });
  // A single text insertion (Tesla dictation/paste) and ordinary typing share
  // this path. The last edit wins; the Send button remains an immediate override.
  input.addEventListener('input',()=>{
    panelRevision++;
    if(['recording','processing'].includes(handsFree.state))wakeInputChanged=true;
    if(commandPreview.active)commandPreview.cancel();
    if(pendingVoice&&input.value.trim()!==pendingVoice.text)
      cancelPendingVoice({preserveDraft:true});
    autoSend.changed();
  });
  input.addEventListener('compositionstart',()=>autoSend.compositionStart());
  input.addEventListener('compositionend',()=>autoSend.compositionEnd());
  // Only the current document can receive TeslaMon playback commands.
  $('#tmForm').addEventListener('submit',event=>{
    event.preventDefault();autoSend.cancel();cancelPendingVoice({preserveDraft:true});cancelMic();void interpret(input.value);
  });
  pet.querySelectorAll('[data-tm]').forEach(button=>
    button.addEventListener('click',()=>{cancelMic();return void issue({
      tool:button.dataset.tm,args:{}
    });}));
  window.addEventListener('storage',event=>{
    if(event.key===AURA_KEY){
      setAuraEnabled(event.newValue!=='0',{persist:false});
    }else if(event.key===DISABLED_KEY){
      // Disabling on any same-origin tab stops this tab's microphone too.
      setUserDisabled(event.newValue==='1',{persist:false});
    }
  });
  document.addEventListener('visibilitychange',()=>{
    if(document.hidden){ordinaryAutostartEpoch++;ordinaryAutostartPending=false;ordinaryLocalStandby=false;ordinaryStandbyNotice='';closeAura();auraVoiceFlow=false;autoSend.cancel();cancelPendingVoice();handsFree.disable();micEpoch++;modelGeneration++;modelBusy=false;generation++;busy=false;cancelMic();sttModelMessage='';localStt.dispose();renderSttModelState();}
    else {enterStartupAura();void refresh();renderVoiceMode();}
  });
  window.addEventListener('pagehide',event=>{
    ordinaryAutostartEpoch++;ordinaryAutostartPending=false;ordinaryLocalStandby=false;ordinaryStandbyNotice='';
    startupAuraPending=false;
    closeAura();auraVoiceFlow=false;autoSend.cancel();cancelPendingVoice();
    handsFree.disable();micEpoch++;modelGeneration++;generation++;cancelMic();
    sttModelMessage='';localStt.dispose();renderSttModelState();
    // BFCache may restore this same document. Keep the inert controls usable,
    // but never restore microphone consent, callbacks, or model state.
    if(!event.persisted){aura.destroy();autoSend.dispose();captureBinding?.dispose();}
    try{speech?.abort();}catch{}
  });
  window.addEventListener('pageshow',event=>{
    if(event.persisted){void refresh();renderVoiceMode();monitorFullscreen();}
  });
  document.addEventListener('fullscreenchange',monitorFullscreen);
  document.addEventListener('webkitfullscreenchange',monitorFullscreen);
  // The existing player can also use a CSS in-page fullscreen fallback.
  const fullscreenObserver=new MutationObserver(monitorFullscreen);
  fullscreenObserver.observe(document.body,{attributes:true,attributeFilter:['class']});
  const screen=document.querySelector('#screen');
  if(screen)fullscreenObserver.observe(screen,{attributes:true,attributeFilter:['class']});
  window.addEventListener('pagehide',event=>{if(!event.persisted)fullscreenObserver.disconnect();});
  monitorFullscreen();
  // Aura may enter once on a fresh document, but is presentation-only until
  // a deliberate voice gesture. A hidden initial load opens on foreground. Dismissal or
  // an already-playing player consumes it; later visibility cannot reopen it.
  enterStartupAura();
  // Discovery updates availability only. Never arm a microphone on load.
  void refresh();
  // Explicit /ha/ and /mac/ and general routed device requests use signed
  // planners. HA actions execute hands-free; Mac actions require a click.
  async function runDeviceCommand(request,entry=null){
    const providerName=request.provider==='mac'?'Mac Control':'Home Assistant';
    auraStage('thinking','Checking '+providerName+'…',{entry});
    try{
      const result=await post('/api/teslamon/'+request.provider+'-plan',
        {text:request.text,session:tabSession});
      if(request.provider==='mac'&&result.status==='confirm_required'&&typeof result.id==='string'){
        // Mac actions retain the separate human approval requirement.
        if(entry!==null&&entry===activeAuraEntry)closeAura();
        showDeviceConfirmation(request,result);
      }else if(result.status==='ok'){
        const message=String(result.message||'Request completed').slice(0,400);
        status(message,'ok');auraStage('complete',message.slice(0,250),{entry});
      }else{
        const message=String(result.message||result.code||providerName+' unavailable').slice(0,250);
        status(message,'warn');auraStage('error',message,{entry,kind:'warn'});
      }
    }catch{
      status(providerName+' command could not be processed.','warn');
      auraStage('error','Could not contact '+providerName,{entry,kind:'warn'});
    }
  }
  function showDeviceConfirmation(request,result){
    const providerName=request.provider==='mac'?'Mac Control':'Home Assistant';
    const existing=document.querySelector('#tmDeviceApproval');
    existing?.remove();
    const prompt=document.createElement('section');
    prompt.id='tmDeviceApproval';prompt.className='tm-device-approval';
    prompt.setAttribute('role','dialog');prompt.setAttribute('aria-modal','true');
    prompt.setAttribute('aria-label','Confirm '+providerName+' change');
    const title=document.createElement('strong');title.textContent='Confirm '+providerName+' change';
    const detail=document.createElement('p');detail.textContent=String(result.message||'Change a device?').slice(0,160);
    const buttons=document.createElement('div');
    const approve=document.createElement('button');approve.type='button';approve.textContent='Confirm';
    const cancel=document.createElement('button');cancel.type='button';cancel.textContent='Cancel';
    const dismiss=()=>prompt.remove();
    cancel.addEventListener('click',()=>{dismiss();status('Device change canceled.','ok');});
    approve.addEventListener('click',async()=>{
      approve.disabled=true;cancel.disabled=true;
      detail.textContent='Applying approved change…';
      try{
        const applied=await post('/api/teslamon/'+request.provider+'-confirm',
          {id:result.id,session:tabSession});
        const success=applied.status==='ok';
        status(String(applied.message||applied.code||(success?'Completed':'Could not complete')),'ok');
        detail.textContent=String(applied.message||applied.code||(success?'Completed':'Could not complete'));
        if(!success)detail.dataset.error='true';
      }catch{detail.textContent=providerName+' could not confirm the action.';}
      finally{approve.remove();cancel.textContent='Close';cancel.disabled=false;}
    });
    buttons.append(approve,cancel);prompt.append(title,detail,buttons);
    document.body.append(prompt);approve.focus({preventScroll:true});
  }
  if(urlDeviceCommand){
    let started=false;
    function runExplicitDeviceCommand(){
      if(started||document.hidden)return;
      started=true;
      const entry=(!userDisabled&&!urlAuraDismissed&&auraEnabled)?
        openAura({phase:'preparing',message:'Request received · '+urlDeviceCommand.provider,
          holdForFrames:true}):null;
      if(entry!==null)aura.setTranscript(urlDeviceCommand.text,{entry});
      void runDeviceCommand(urlDeviceCommand,entry);
    }
    document.addEventListener('visibilitychange',()=>{
      if(!document.hidden)runExplicitDeviceCommand();
    });
    runExplicitDeviceCommand();
  }
  if(urlVideoCommand){
    // A URL GET shows the app; only a signed POST after readiness classifies
    // the command. Repeated visibility, tab reload or delayed replies cannot
    // cause a second dispatch within the same document.
    let commandDispatched=false;
    function showUrlAura(){
      if(document.hidden||urlAuraDismissed||!auraEnabled||userDisabled)return null;
      if(urlAuraEntry&&aura.active)return urlAuraEntry;
      const entry=openAura({phase:'preparing',message:'Command received · checking intent…',
        holdForFrames:true});
      if(entry!==null)aura.setTranscript(urlVideoCommand,{entry});
      return entry;
    }
    async function runUrlCommandOnceVisible(){
      if(commandDispatched||document.hidden)return;
      commandDispatched=true;
      const entry=showUrlAura();
      auraStage('thinking','Codex is routing your request…',{entry});
      let route;
      try{
        for(let attempt=0;attempt<3;attempt++){
          route=await post('/api/teslamon/url-route',
            {text:urlVideoCommand,session:tabSession});
          if(document.hidden)return;
          if(route?.code!=='codex_busy'||attempt===2)break;
          auraStage('thinking','Codex is busy · retrying…',{entry});
          await new Promise(resolve=>setTimeout(resolve,1000*(attempt+1)));
          if(document.hidden)return;
        }
        if(route?.status==='ok'&&['ha','mac'].includes(route.route)){
          // HA writes are authenticated and allowlisted, then applied without
          // a second tap. Mac writes still require browser approval.
          await runDeviceCommand({provider:route.route,text:route.text},entry);
          return;
        }
        if(route?.status==='ok'&&route.route==='answer'){
          status(route.message,'ok');
          auraStage('complete',route.message,{entry});
          return;
        }
        if(route?.status==='ok'&&route.route==='video'){
          for(let attempt=0;attempt<48;attempt++){
            if(document.hidden)return;
            if(localPlayer.ready){
              enabled=true;selected='this_tab';
              auraStage('thinking','Sending video request to Codex…',{entry});
              await interpret(route.text,{allowClosed:true,videoOnly:true,entry});
              return;
            }
            await new Promise(resolve=>setTimeout(resolve,250));
          }
          auraStage('error','The player did not become ready',{entry,kind:'warn'});
          return;
        }
        const message=route?.message||({
          codex_busy:'Codex is busy · retry later',
          codex_usage_limit:'Codex usage limit reached · retry after reset',
          codex_unavailable:'Codex is unavailable right now',
          codex_timeout_or_cancelled:'Codex could not finish routing this request'
        }[route?.code])||'This command is not supported by the connected tools';
        status(message,'warn');auraStage('error',message,{entry,kind:'warn'});
      }catch{
        if(!document.hidden){
          status('Codex routing service could not be reached.','warn');
          auraStage('error','Could not connect · try again',{entry,kind:'warn'});
        }
      }
    }
    document.addEventListener('visibilitychange',()=>{
      if(!document.hidden)void runUrlCommandOnceVisible();
    });
    void runUrlCommandOnceVisible();
  }

}
