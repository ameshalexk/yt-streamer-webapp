// TeslaMon Aura is presentation only; it never owns a microphone or command.
const PHASES=new Set(['standby','preparing','listening','transcribing','thinking','acting','complete','error']);
export function createTeslaMonAura({document:doc=globalThis.document,onDismiss=()=>{},onHoldStart=()=>{},onHoldEnd=()=>{},onHoldCancel=()=>{},onTapStart=null,onVoiceMode=()=>{},onMicAction=()=>{},onFullscreenTap=()=>{}}={}){
  if(!doc?.body)throw new TypeError('Aura needs a document with a body');
  const root=doc.createElement('section');
  root.id='tmAura';
  root.className='tm-aura';
  root.hidden=true;
  root.tabIndex=0;
  root.setAttribute('role','dialog');
  root.setAttribute('aria-modal','true');
  root.setAttribute('aria-label','TeslaMon Aura. Double tap to dismiss. Press Escape to close.');
  root.setAttribute('aria-keyshortcuts','Escape');
  root.innerHTML=`
    <div class="ta-ambient ta-ambient-left" aria-hidden="true"></div>
    <div class="ta-ambient ta-ambient-right" aria-hidden="true"></div>
    <div class="ta-grid" aria-hidden="true"></div>
    <div class="ta-grain" aria-hidden="true"></div>
    <div class="ta-stage">
      <div class="ta-visual" aria-hidden="true">
        <div class="ta-halo ta-halo-outer"></div>
        <div class="ta-halo ta-halo-middle"></div>
        <div class="ta-halo ta-halo-inner"></div>
        <div class="ta-orb"><div class="ta-orb-shine"></div><div class="ta-orb-center"></div></div>
        <div class="ta-star ta-star-one">✦</div><div class="ta-star ta-star-two">✧</div>
      </div>
      <div class="ta-wave" aria-hidden="true">${Array.from({length:25},(_,i)=>'<i style="--i:'+i+'"></i>').join('')}</div>
      <h1 class="ta-title">I am listening</h1>
      <p class="ta-hint">What would you like me to do?</p>
      <p class="ta-caption" id="tmAuraDetail" role="status" aria-live="polite"></p>
      <div class="ta-voice-controls" hidden>
        <label>Voice <select class="ta-voice-mode">
          <option value="off">Off</option><option value="local">Local</option><option value="gemini">Gemini</option>
        </select></label>
        <button class="ta-talk" type="button">Talk</button>
        <button class="ta-voice-mic" type="button" hidden></button>
        <button class="ta-fullscreen-confirm" type="button" hidden>Tap for fullscreen</button>
        <p class="ta-voice-status" role="status" aria-live="polite"></p>
      </div>
      <div class="ta-command-preview" id="tmAuraCommandPreview" hidden></div>
    </div>`;
  doc.body.append(root);
  const detail=root.querySelector('#tmAuraDetail');
  const title=root.querySelector('.ta-title');
  const hint=root.querySelector('.ta-hint');
  const voiceControls=root.querySelector('.ta-voice-controls');
  const voiceMode=root.querySelector('.ta-voice-mode');
  const talk=root.querySelector('.ta-talk');
  const mic=root.querySelector('.ta-voice-mic');
  const voiceStatus=root.querySelector('.ta-voice-status');
  const fullscreenConfirm=root.querySelector('.ta-fullscreen-confirm');
  voiceMode?.addEventListener('change',()=>onVoiceMode(voiceMode.value));
  mic?.addEventListener('click',event=>{event.stopPropagation();if(!root.hidden)onMicAction(event);});
  fullscreenConfirm?.addEventListener('click',event=>{event.stopPropagation();if(!root.hidden)onFullscreenTap(event);});
  talk?.addEventListener('click',event=>{
    event.stopPropagation();
    if(!root.hidden&&captureOnHold&&!talk.disabled)onTapStart?.({entry,event});
  });
  function setVoiceControls({mode,available,micLabel,micDisabled,status,fullscreenFallback}={}){
    if(!voiceControls)return;
    voiceMode.value=mode;
    talk.disabled=!available;
    talk.hidden=mode==='off';
    mic.hidden=!micLabel;
    mic.disabled=Boolean(micDisabled);
    if(mic.textContent!==micLabel)mic.textContent=micLabel;
    if(voiceStatus.textContent!==status)voiceStatus.textContent=status||'';
    fullscreenConfirm.hidden=!fullscreenFallback;
  }
  const renderCommandPreview=createTeslaMonCommandPreviewView({container:root.querySelector('#tmAuraCommandPreview')});
  let requestCard=null;
  const headings={
    standby:['TeslaMon Aura','Ready for a command'],
    preparing:['Getting ready','Preparing your request'],
    listening:['I am listening','What would you like me to do?'],
    transcribing:['Understanding your request','Processing your words'],
    thinking:['Working on your request','Searching for the right video'],
    acting:['Starting playback','Waiting for the player'],
    complete:['Request complete',''],
    error:['Request could not finish','You can retry your request'],
  };
  const HOLD_MS=250,DOUBLE_TAP_MS=350,MOVE_LIMIT=12,TOUCH_CLICK_WAIT_MS=180;
  let mode='standby',entry=0,pointer=null,lastTapAt=0,captureOnHold=false,keyboardHold=null;
  let touchDismissTimer=null,singleTapTimer=null,tapEnabled=false;
  function owned(token){return token===undefined||token===entry;}
  function focusDialog(){
    try{root.focus({preventScroll:true});}catch{root.focus();}
  }
  function containFocus(event){
    if(!root.hidden&&!root.contains(event.target))focusDialog();
  }
  function handleDocumentKeydown(event){
    if(root.hidden)return;
    if(event.key==='Escape'){
      dismiss(event);
      return;
    }
    const button=event.target.closest?.('button,select');
    if(event.key==='Tab'){
      const stops=[root,...root.querySelectorAll('button:not(:disabled), select:not(:disabled)')]
        .filter(node=>!node.closest('[hidden]'));
      const index=stops.indexOf(doc.activeElement);
      const next=(index+(event.shiftKey?-1:1)+stops.length)%stops.length;
      event.preventDefault();
      event.stopPropagation();
      stops[next]?.focus();
      return;
    }
    if(button&&root.contains(button))return;
    if(event.code==='Space'&&captureOnHold){
      event.preventDefault();
      event.stopPropagation();
      if(!event.repeat&&!keyboardHold&&!pointer&&touchDismissTimer===null){
        lastTapAt=0;
        const state=keyboardHold={entry,holding:false,timer:null};
        state.timer=setTimeout(()=>{
          if(keyboardHold!==state)return;
          state.holding=true;
          onHoldStart({entry:state.entry,event});
        },HOLD_MS);
      }
    }
  }
  function handleDocumentKeyup(event){
    if(event.code!=='Space'||!keyboardHold)return;
    event.preventDefault();event.stopPropagation();
    const state=keyboardHold;keyboardHold=null;clearTimeout(state.timer);
    if(state.holding)onHoldEnd({entry:state.entry,event});
  }
  doc.addEventListener('focusin',containFocus,true);
  doc.addEventListener('keydown',handleDocumentKeydown,true);
  doc.addEventListener('keyup',handleDocumentKeyup,true);
  doc.defaultView?.addEventListener('blur',onWindowBlur);
  function setPhase(next,{entry:token}={}){
    if(!owned(token))return false;
    mode=PHASES.has(next)?next:'standby';
    root.dataset.phase=mode;
    [title.textContent,hint.textContent]=headings[mode];
    return true;
  }
  function setStatus(value,{kind='info',entry:token}={}){
    if(!owned(token))return false;
    detail.textContent=String(value||'').slice(0,140);
    detail.dataset.kind=kind==='warn'?'warn':'info';
    return true;
  }
  function setTranscript(value,{entry:token}={}){
    if(!owned(token))return false;
    const text=String(value||'').trim().slice(0,220);
    if(!text){requestCard?.remove();requestCard=null;return true;}
    if(!requestCard){
      requestCard=doc.createElement('div');
      requestCard.className='ta-transcript';
      const label=doc.createElement('span');
      label.textContent='RECEIVED REQUEST';
      const received=doc.createElement('p');
      received.id='tmAuraTranscript';
      requestCard.append(label,received);
      detail.before(requestCard);
    }
    // Never interpret URL text as markup.
    requestCard.querySelector('p').textContent=text;
    return true;
  }
  function setCommandPreview(view,{entry:token}={}){
    if(!owned(token))return false;
    const focusedInside=root.contains(doc.activeElement)&&doc.activeElement!==root;
    renderCommandPreview(view);
    // When a playback choice is active, keep its focus cycle independent of
    // the mode switch. Voice controls come back when the preview is closed.
    if(voiceControls)voiceControls.hidden=Boolean(view)||!captureOnHold||typeof onTapStart!=='function';
    if(focusedInside&&(!doc.activeElement||!root.contains(doc.activeElement)||doc.activeElement.closest('[hidden]')))
      focusDialog();
    root.toggleAttribute('data-command-preview',Boolean(view));
    return true;
  }
  function attachToFullscreen(){
    const host=doc.fullscreenElement||doc.webkitFullscreenElement||doc.body;
    if(root.parentElement!==host){
      host.append(root);
      if(!root.hidden)focusDialog();
    }
  }
  function open({phase='standby',status='',captureOnHold:canCapture=false,captureOnTap=false}={}){
    cancelPointer('reopen');
    cancelKeyboard('reopen');
    clearTouchDismiss();
    attachToFullscreen();
    entry++;
    setTranscript('',{entry});
    setCommandPreview(null,{entry});
    lastTapAt=0;
    captureOnHold=Boolean(canCapture);
    tapEnabled=Boolean(canCapture&&captureOnTap);
    if(voiceControls)voiceControls.hidden=!captureOnHold||typeof onTapStart!=='function';
    root.setAttribute('aria-label',captureOnHold
      ?'TeslaMon Aura. Press and hold, or hold Space, to record. Release to send. Double tap or press Escape to dismiss.'
      :'TeslaMon Aura. Double tap to dismiss. Press Escape to close.');
    root.hidden=false;
    setPhase(phase);
    setStatus(status);
    focusDialog();
    return entry;
  }
  function close(){
    if(root.hidden)return;
    cancelPointer('hidden');
    cancelKeyboard('hidden');
    clearTouchDismiss();
    root.hidden=true;
    setTranscript('');
    setCommandPreview(null);
    if(doc.activeElement===root)try{root.blur();}catch{}
  }
  function dismiss(event){
    if(root.hidden)return;
    event?.preventDefault?.();
    event?.stopPropagation?.();
    close();
    onDismiss(entry,event?.type==='keydown'?'keyboard':'pointer');
  }
  function cancelPointer(reason){
    if(!pointer)return;
    const active=pointer;
    pointer=null;
    lastTapAt=0;
    clearTimeout(active.timer);
    if(active.holding)onHoldCancel({entry:active.entry,reason});
    try{root.releasePointerCapture(active.id);}catch{}
  }
  function cancelKeyboard(reason){
    if(!keyboardHold)return;
    const active=keyboardHold;
    keyboardHold=null;
    clearTimeout(active.timer);
    if(active.holding)onHoldCancel({entry:active.entry,reason});
  }
  function clearTouchDismiss(){
    clearTimeout(singleTapTimer);singleTapTimer=null;
    clearTimeout(touchDismissTimer);
    touchDismissTimer=null;
  }
  function onWindowBlur(){
    cancelPointer('blur');
    cancelKeyboard('blur');
    clearTouchDismiss();
    lastTapAt=0;
  }
  function isolate(event){event.preventDefault();event.stopPropagation();}
  root.addEventListener('pointerdown',event=>{
    if(event.target.closest('button,select,label,.tmcp-transcript'))return;
    isolate(event);
    if(!event.isPrimary||event.button!==0||root.hidden||keyboardHold||touchDismissTimer!==null)return;
    cancelPointer('replaced');
    const startedAt=Date.now();
    const secondTap=lastTapAt>0&&startedAt-lastTapAt<=DOUBLE_TAP_MS;
    if(secondTap){clearTimeout(singleTapTimer);singleTapTimer=null;}
    const state=pointer={id:event.pointerId,x:event.clientX,y:event.clientY,holding:false,entry,startedAt,secondTap};
    try{root.setPointerCapture(event.pointerId);}catch{}
    // Reserve a press that starts inside the double-tap window for dismissal.
    // A slow second touch must not accidentally turn into a mic command.
    if(captureOnHold&&!secondTap){
      state.timer=setTimeout(()=>{
        if(pointer!==state||state.moved)return;
        state.holding=true;
        lastTapAt=0;
        onHoldStart({entry:state.entry,event});
      },HOLD_MS);
    }
  },{capture:true});
  root.addEventListener('pointermove',event=>{
    if(pointer?.id!==event.pointerId)return;
    isolate(event);
    if(Math.hypot(event.clientX-pointer.x,event.clientY-pointer.y)>MOVE_LIMIT){
      pointer.moved=true;
      cancelPointer('drag');
    }
  },{capture:true});
  root.addEventListener('pointercancel',event=>{
    if(pointer?.id===event.pointerId){isolate(event);cancelPointer('pointercancel');}
  },{capture:true});
  root.addEventListener('lostpointercapture',event=>{
    if(pointer?.id===event.pointerId)cancelPointer('lostpointercapture');
  },{capture:true});
  root.addEventListener('pointerup',event=>{
    if(!pointer||pointer.id!==event.pointerId)return;
    isolate(event);
    const state=pointer;
    const valid=!state.moved&&Math.hypot(event.clientX-state.x,event.clientY-state.y)<=MOVE_LIMIT;
    pointer=null;
    clearTimeout(state.timer);
    try{root.releasePointerCapture(state.id);}catch{}
    if(!valid){lastTapAt=0;if(state.holding)onHoldCancel({entry:state.entry,reason:'drag'});return;}
    if(state.holding){onHoldEnd({entry:state.entry,event});return;}
    const now=Date.now();
    if(now-state.startedAt>=HOLD_MS){lastTapAt=0;return;}
    if(state.secondTap){
      lastTapAt=0;
      // Keep the hit target visible until the synthesized click is consumed.
      // Some Tesla browsers omit that click, so also provide a short fallback.
      if(event.pointerType==='touch')touchDismissTimer=setTimeout(()=>dismiss(),TOUCH_CLICK_WAIT_MS);
      else dismiss(event);
    }else {
      lastTapAt=now;
      // Give a second tap time to dismiss without starting a microphone.
      // The dedicated Talk button never waits for this double-tap window.
      if(tapEnabled&&!talk?.disabled){
        singleTapTimer=setTimeout(()=>{
          singleTapTimer=null;
          if(!root.hidden&&entry===state.entry&&!pointer&&!talk?.disabled)onTapStart?.({entry:state.entry,event});
        },DOUBLE_TAP_MS);
      }
    }
  },{capture:true});
  // Native and synthesized clicks must never pass through the visual to the player.
  root.addEventListener('click',event=>{
    if(event.target.closest('button,select,label'))return;
    isolate(event);
    if(touchDismissTimer!==null&&event.button===0)dismiss(event);
  },{capture:true});
  root.addEventListener('click',event=>event.stopPropagation());
  root.addEventListener('keydown',event=>event.stopPropagation());
  root.addEventListener('keyup',event=>event.stopPropagation());
  root.addEventListener('contextmenu',isolate,{capture:true});
  setPhase('standby');
  return Object.freeze({
    open,close,setPhase,setStatus,setTranscript,setCommandPreview,attachToFullscreen,setVoiceControls,
    get active(){return !root.hidden;},
    get phase(){return mode;},
    get entry(){return entry;},
    get element(){return root;},
    destroy(){
      close();
      doc.removeEventListener('focusin',containFocus,true);
      doc.removeEventListener('keydown',handleDocumentKeydown,true);
      doc.removeEventListener('keyup',handleDocumentKeyup,true);
      doc.defaultView?.removeEventListener('blur',onWindowBlur);
      root.remove();
    },
  });
}

// Shared renderer for the Aura overlay and the compact command panel. Its DOM
// nodes are created once; repeated countdown/progress updates only change text.
export function createTeslaMonCommandPreviewView({container}={}){
  if(!container)throw new TypeError('Command preview needs a container');
  container.classList.add('tm-command-preview');
  container.setAttribute('aria-live','polite');
  container.setAttribute('aria-atomic','false');
  container.hidden=true;
  const doc=container.ownerDocument;
  const heading=doc.createElement('div');heading.className='tmcp-heading';heading.textContent='I heard';
  const transcript=doc.createElement('p');transcript.className='tmcp-transcript';
  const progress=doc.createElement('p');progress.className='tmcp-progress';progress.setAttribute('role','status');
  const candidate=doc.createElement('div');candidate.className='tmcp-candidate';
  const title=doc.createElement('strong');title.className='tmcp-title';
  const creator=doc.createElement('span');creator.className='tmcp-creator';
  candidate.append(title,creator);
  const choicesEl=doc.createElement('div');choicesEl.className='tmcp-choices';
  choicesEl.setAttribute('role','group');choicesEl.setAttribute('aria-label','Video matches');
  choicesEl.hidden=true;
  const countdown=doc.createElement('p');countdown.className='tmcp-countdown';
  const actions=doc.createElement('div');actions.className='tmcp-actions';
  const play=doc.createElement('button');play.type='button';play.className='tmcp-play';
  const alternates=doc.createElement('button');alternates.type='button';alternates.className='tmcp-alternates';
  const retry=doc.createElement('button');retry.type='button';retry.className='tmcp-retry';
  const backToChat=doc.createElement('button');backToChat.type='button';backToChat.className='tmcp-back';
  actions.append(play,retry);container.replaceChildren(heading,transcript,progress,candidate,choicesEl,countdown,actions);
  let latest=null,renderedChoices=null;
  play.addEventListener('click',()=>latest?.onPlay?.());
  alternates.addEventListener('click',()=>latest?.onShowAlternates?.());
  retry.addEventListener('click',()=>latest?.onRetry?.());
  backToChat.addEventListener('click',()=>latest?.onBackToChat?.());
  const write=(node,text)=>{if(node.textContent!==text)node.textContent=text;};
  const focusControl=node=>{
    if(!node||typeof node.focus!=='function')return;
    try{node.focus({preventScroll:true});}catch{node.focus();}
  };
  return function render(view){
    const hadFocus=Boolean(doc?.activeElement&&container.contains(doc.activeElement));
    latest=view||null;container.hidden=!view;
    view=view||{};
    const heard=String(view.transcript||'');
    heading.hidden=transcript.hidden=!heard;
    write(transcript,heard);
    write(progress,String(view.message||''));
    progress.hidden=!view.message;
    const item=view.candidate||{};
    write(title,String(item.title||''));
    write(creator,String(item.creator||''));
    candidate.hidden=!item.title&&!item.creator;
    const nextChoices=Array.isArray(view.choices)&&view.choices.length?view.choices:null;
    if(nextChoices!==renderedChoices){
      renderedChoices=nextChoices;
      if(nextChoices){
        const nodes=nextChoices.slice(0,3).map(choice=>{
          const choiceItem=choice?.candidate||{};
          const choiceTitle=String(choiceItem.title||'');
          const choiceCreator=String(choiceItem.creator||'');
          const button=doc.createElement('button');
          button.type='button';button.className='tmcp-choice';
          button.setAttribute('aria-label',choiceCreator?`Play ${choiceTitle} by ${choiceCreator}`:`Play ${choiceTitle}`);
          // Build the source from a YouTube ID at the point of use. Search
          // metadata never supplies the image host, path, or attributes.
          const id=choiceItem.media_id;
          if(typeof id==='string'&&/^[A-Za-z0-9_-]{11}$/.test(id)){
            button.classList.add('tmcp-choice-with-thumbnail');
            const image=doc.createElement('img');
            image.className='tmcp-thumbnail';image.alt='';image.referrerPolicy='no-referrer';
            image.src=`https://i.ytimg.com/vi/${id}/mqdefault.jpg`;
            button.append(image);
          }
          const label=doc.createElement('span');label.className='tmcp-choice-label';
          const t=doc.createElement('strong');t.className='tmcp-title';t.textContent=choiceTitle;
          label.append(t);
          if(choiceCreator){
            const c=doc.createElement('span');c.className='tmcp-creator';c.textContent=choiceCreator;
            label.append(c);
          }
          button.append(label);
          button.addEventListener('click',()=>{if(latest?.choices===nextChoices)choice?.onSelect?.();});
          return button;
        });
        choicesEl.replaceChildren(...nodes);
        choicesEl.hidden=false;
      }else{
        choicesEl.hidden=true;
        if(choicesEl.childElementCount)choicesEl.replaceChildren();
      }
    }
    const seconds=view.seconds;
    write(countdown,seconds==null?'':`Fullscreen in ${seconds} ${seconds===1?'second':'seconds'}`);
    countdown.hidden=seconds==null;
    write(play,view.playLabel||'Play now');
    write(alternates,view.alternatesLabel||'Other matches');
    write(retry,view.retryLabel||'Stop & retry');
    write(backToChat,view.backToChatLabel||'Back to chat');
    play.hidden=typeof view.onPlay!=='function';
    const hasAlternates=typeof view.onShowAlternates==='function';
    if(hasAlternates){
      if(alternates.parentNode!==actions)actions.insertBefore(alternates,retry);
    }else if(alternates.parentNode){
      alternates.remove();
    }
    retry.hidden=typeof view.onRetry!=='function';
    const hasBackToChat=Boolean(nextChoices&&typeof view.onBackToChat==='function');
    if(hasBackToChat){
      if(backToChat.parentNode!==actions)actions.append(backToChat);
    }else if(backToChat.parentNode){
      backToChat.remove();
    }
    actions.hidden=play.hidden&&!hasAlternates&&retry.hidden&&!hasBackToChat;
    if(hadFocus&&!container.hidden){
      const active=doc.activeElement;
      if(!active||!container.contains(active)||Boolean(active.closest?.('[hidden]'))){
        const next=(!choicesEl.hidden&&choicesEl.querySelector('button:not([hidden])'))
          ||(!actions.hidden&&actions.querySelector('button:not([hidden])'));
        if(next)focusControl(next);
      }
    }
  };
}
