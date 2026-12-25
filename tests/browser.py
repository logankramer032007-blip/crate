"""Run python tests/browser.py with Playwright and Chromium installed."""

import io
import json
import shutil
import subprocess
import sys
import wave
from pathlib import Path

from playwright.sync_api import sync_playwright

# Route to repository files and an offline, silent audio sample.
root = Path(__file__).resolve().parents[1]
if shutil.which("node"):
    subprocess.run(["node", str(root / "tests/learning.cjs")], check=True)
    subprocess.run(["node", str(root / "tests/evaluate.cjs")], check=True)
audio = io.BytesIO()
with wave.open(audio, "wb") as out:
    out.setparams((1, 2, 8000, 0, "NONE", "NONE"))
    out.writeframes(bytes(32000))

with sync_playwright() as pw:
    b = pw.chromium.launch(executable_path=shutil.which("chromium"))
    p = b.new_page()
    errors = []
    p.on("pageerror", lambda e: errors.append(str(e)))
    p.set_default_timeout(10000)

    def router(r):
        u = r.request.url
        if "app.js?" in u:
            return r.fulfill(
                content_type="application/javascript",
                body=(root / "app.js").read_text()
                + """\nwindow.test={
    // Identical similarity to the query, different secondary qualities.
    clue(i) { learnFrom(lastSearch.state.groups[i].songs[0].s,0.1,"search"); },
    autoFixture(){
      window.runs=[];
      for (const name of ["Alpha","Beta","Gamma"]) songs.set(name,{id:name,artist:name,title:name,emb:new Float32Array([1,0])});
      ensureSong=async(c,job)=>{await sleep(300);check(job);return c.id};
      describeSong=async()=>({profile:ALL_TRAITS.map(()=>0),keys:[],sections:[],tags:[],review:"Fixture"});
      getTraitVecs=async()=>ALL_TRAITS.map(()=>new Float32Array([1,0]));
      discoverByProducers=async()=>({links:new Map(),credits:[]});
      discoverByListeners=async()=>new Map();
      ask=async()=>null;
      discoverFrom=discoverByDescription=snowball=deepen=deepenTop=sameArtistsDiscover=async()=>false;
      pickArtists=async(t,exclude)=>{
        runs.push([...exclude]);
        return {groups:[{name:"Gamma",key:"gamma",score:1,songs:[{s:songs.get("Gamma"),score:1}]}]};
      };
    },
    setActive(ranked){
      ranked.target=new Float32Array([1,0]);
      lastSearch={state:ranked};
      renderResults(ranked);
    },
    quality(){
      songs.clear();libVersion++;
      taste={likes:[],passes:[],banned:[],traits:{},liked:{}};
      const track=(id,v)=>{
        const s={id,title:id,artist:id,emb:unit(v),discovered:true};
        songs.set(id,s);return s;
      };
      const target=track("seed",[1,0,0]).emb;
      const a=track("a",[.8,.6,0]), b=track("b",[.8,-.6,0]);
      track("liked",[.9,.4,0]);track("unrelated",[0,-1,0]);
      track("disliked",[.9,-.4,0]);track("far",[0,1,0]);
      const exclude=new Set(["seed"]);
      const delta=(desc=null)=>{
        const score=makeScorer(target,exclude,desc);
        return score(a).score-score(b).score;
      };
      const neutral=delta();
      taste.likes=["unrelated"];const unrelated=delta();
      taste.likes=["liked"];const liked=delta();
      taste.likes=[];taste.passes=["disliked"];const passed=delta();
      taste.passes=[];
      const vecs=ALL_TRAITS.map((_,i)=>unit(i===0?[0,1,0]:i===1?[0,-1,0]:[0,0,1]));
      const focused=i=>delta({vecs,weights:[],focus:[i]});
      const seeds=[target,a.emb,b.emb,songs.get("far").emb];
      let error=0;
      for(const w of [0.15,0.5,1]) for(const k of [1,3]){
        const similarity=seedSimilarity(target,Object.assign(seeds,{w,k}));
        for(const {emb} of songs.values()){
          const sorted=seeds.map(v=>dot(v,emb)).sort((a,b)=>b-a);
          const exact=w*dot(target,emb)+(1-w)*sorted.slice(0,k).reduce((x,y)=>x+y,0)/k;
          error=Math.max(error,Math.abs(similarity(emb)-exact));
        }
      }
      picked=["seed"];renderFocus([vecs.map((_,i)=>i%2?0:1)]);
      return {neutral,unrelated,liked,passed,positive:focused(0),negative:focused(1),error};
    },
    async votes(){
      const get=jsonp, listen=listenToTracks;
      let requests=0;
      const track=name=>({artist:{name},preview:"preview"});
      try {
        jsonp=async url=>{
          if(url.includes("search/playlist"))return {data:[{id:1},{id:2}]};
          requests++;
          return {data:(url.includes("/1/")?["Solo","Solo","Solo","Shared"]:["Shared"]).map(track)};
        };
        listenToTracks=async list=>list.map(t=>t.artist.name);
        const order=await discoverByDescription([],{},ANY,[["rock",1],["pop",1]],2001);
        return [requests,order];
      } finally {jsonp=get;listenToTracks=listen}
    },
    async depthTest(pin){
    let calls=0;
    const artist=pin?"Pinned":"Automatic", key=primaryArtist(artist);
    const tracks=Array.from({length:9},(_,i)=>({artist,id:artist+i,title:"Song "+(i+1),emb:new Float32Array([1,0])}));
    findArtistSongs=async()=>{calls++;return tracks};
    listenToAll=async list=>{for(const s of list)songs.set(s.id,s);libVersion++};
    await listenToAll(tracks.slice(0,1));
    const scorer=s=>({score:s.title==="Song 6"?1:0.8});
    const exclude=new Set(), recent={tracks:new Set()};
    const g=groupFor(key,scorer,exclude,recent);
    const state={groups:[g],scorer,exclude,recent};
    lastSearch={state};
    renderResults(state);
    const button=document.querySelector("#resultList .moreby");
    if(pin)button.focus();
    await deepen(state,{},3);
    await deepenTop(state,{});
    const kept=document.activeElement===button;
    const title=g.songs[0].s.title;
    await toggleMoreBy(state,g);
    return [calls,g.heard,title,kept,document.querySelector(".morelist .t")?.textContent];
    },offlinePlaylist(){
    let start=3;
    warmUp=discoverFrom=discoverByListeners=sameArtistPicks=deepen=async()=>[];
    getTraitVecs=async()=>ALL_TRAITS.map(()=>new Float32Array([1,0]));
    describePlaylist=async pl=>({list:pl.ids.map(id=>songs.get(id)),tags:[],profile:ALL_TRAITS.map(()=>0),topArtists:[]});
    pickArtists=async()=>({groups:[start++,start++].map(i=>({key:"artist "+i,songs:[{s:songs.get("au:"+i),score:1}]}))});
    findForPlaylist=async state=>Object.assign(state,await pickArtists(),{desc:{vecs:await getTraitVecs(),weights:[],tags:[]}});
    },rememberList,recentExclusions,recording,blocked,tasteMark,readFeedback,loadPlaylist,parsePlaylist,activeTune,importData,flowOrder,pickArtists,renderResults, P,songs,updateStat,listenTo,checkPlaylistLink,renderPlaylistSummary};""",
            )
        if u.startswith("https://media.example/"):
            return r.fulfill(content_type="audio/wav", body=audio.getvalue())
        if u.startswith("http://localhost:3000/"):
            name = u.split("?")[0].removeprefix("http://localhost:3000/") or "index.html"
            if (root / name).is_file():
                return r.fulfill(path=str(root / name))
        r.abort()

    p.route("**/*", router)
    p.goto("http://localhost:3000/")
    p.wait_for_function("!!window.test")
    assert not errors, errors
    for w in [320, 390, 768, 1280]:
        p.set_viewport_size({"width": w, "height": 844})
        for name in ["search", "playlist", "radar", "library"]:
            p.click("[data-view=" + name + "]")
            if name in ["search", "playlist"]:
                p.click(".settings:visible summary")
                boxes = [
                    x.bounding_box()
                    for x in p.locator(".tune input[type=range]:visible").all()
                ]
                assert (
                    len(boxes) == 5
                    and len({(x["x"], x["width"], x["height"]) for x in boxes}) == 1
                )
            assert p.evaluate("document.body.scrollWidth <= innerWidth"), (w, name)
            if name in ["search", "playlist"]:
                p.click(".settings:visible summary")
    print("4 widths, 4 sections OK")
    p.click("[data-view=search]")
    p.click(".settings:visible summary")
    assert p.locator(".tune input:checked").count() == 10
    assert p.locator(".tune input[type=range]:disabled").count() == 10
    assert p.is_disabled("#underNum")
    p.uncheck("#skipUnder")
    p.fill("#underNum", "12k")
    p.check("#skipUnder")
    assert p.is_disabled("#underNum2") and "12,000" not in p.inner_text(
        ".summary >> nth=0"
    )
    p.uncheck("#skipUnder")
    assert p.input_value("#underNum2") == "12,000"
    p.uncheck("#tuneS .skip input[aria-label='No preference for Energy']")
    assert p.locator("#tuneP input[type=range]:enabled").count() == 2
    p.evaluate("""()=>{
 const ranges=[...document.querySelectorAll('#tuneS input[data-k]')];
 const boxes=[...document.querySelectorAll('#tuneS input[type=checkbox]:not(#skipUnder)')];
 for(const n of [-100,0,100]){
 for(const i of ranges){i.value=n;i.dispatchEvent(new Event('input'))}
 for(let m=0;m<16;m++){
 boxes.forEach((b,j)=>{if(b.checked!==Boolean(m&(1<<j))) b.click()})
 const t=test.activeTune()
 ranges.forEach((i,j)=>{if(t[i.dataset.k] !== (boxes[j].checked?0:n/50))throw Error('ranking')})
 }}
 }""")
    # Returning users may have old enabled flags and stored nonzero positions.
    p.evaluate("""()=>{
      localStorage['crate.ignoredAxes.v2']='[]';
      localStorage['crate.skipUnder']='false';
      document.querySelectorAll('#tuneS input:checked').forEach(b=>b.click());
    }""")
    p.reload()
    assert p.locator(".tune input:checked").count() == 10
    assert p.locator(".tune input[type=range]:disabled").count() == 10
    assert p.evaluate("Object.values(test.activeTune()).every(v=>v===0)")
    assert p.is_disabled("#underNum2")
    if not p.locator(".settings:visible").evaluate("el=>el.open"):
        p.click(".settings:visible summary")
    p.uncheck("#skipUnder")
    assert p.input_value("#underNum2") == "12,000"
    assert p.locator(".tune input[type=range]:enabled").count() == 2
    p.click("#tuneS .thead button")
    assert (
        p.input_value("#under") == "0"
        and p.locator(".tune input[type=range]:disabled").count() == 10
    )
    print("48 slider states, persistence, reset passed")
    p.click("#help")
    p.keyboard.press("Escape")
    p.focus("[data-tab=lib]")
    p.keyboard.press("ArrowRight")
    assert p.locator("#fileDrop").is_visible()
    p.click("[data-tab=file]")
    p.set_input_files(
        "#seedFile",
        {"name": "demo.wav", "mimeType": "audio/wav", "buffer": audio.getvalue()},
    )
    assert "demo.wav" in p.inner_text("#fileName")
    p.click("[data-tab=lib]")
    p.fill("#libSearch", "test")
    p.get_by_text("No songs found.", exact=False).wait_for()
    assert "No songs" in p.inner_text("#suggest")
    p.fill("#libSearch", "")
    for file, data in [
        ("t.csv", "Track Name,Artist Name(s)\nOne,Singer"),
        ("t.m3u", "#EXTM3U\n#EXTINF:3,Singer - One"),
        ("t.txt", "One - Singer"),
        (
            "t.xml",
            "<plist><dict><dict><dict><key>Name</key><string>One</string><key>Artist</key><string>Singer</string></dict></dict></dict></plist>",
        ),
    ]:
        assert (
            p.evaluate(
                "([file,text])=>test.parsePlaylist(text,file).items.length",
                [file, data],
            )
            == 1
        )
    print("audio selection, failure, parsers passed")
    print(
        p.evaluate("""async()=>{
 const data={songs:Array.from({length:12},(_,i)=>({id:'au:'+i,source:'audius',title:'Track '+i,artist:'Artist '+i,previewUrl:'https://media.example/'+i,discovered:true,emb:btoa(String.fromCharCode(...new Uint8Array(new Float32Array([i/12,1-i/12]).buffer)))}))};
 await test.importData(data);test.updateStat();
 const ranked=await test.pickArtists(new Float32Array([1,0]),new Set(),new Set());test.setActive(ranked);return ranked.groups.length;
 }""")
    )
    assert p.locator(".acard").count() == 10
    p.locator(".acard .play").first.click()
    p.wait_for_function("test.P.el.currentTime>0")
    p.wait_for_function("test.P.el.ended && !test.P.playing")
    assert p.evaluate("test.P.i") == 0
    p.click("#pPlay")
    p.wait_for_function("test.P.playing && test.P.i === 0")
    p.click("#pPlay")
    p.click("#queueBtn")
    assert p.locator("#upNext li").count() == 10
    p.locator("#upNext li button").nth(1).click()
    assert p.evaluate("test.P.i") == 1
    p.click("[data-view=library]")
    assert p.locator("#player").is_visible()
    p.click("#collection summary")
    p.fill("#filterLibrary", "Track 11")
    assert p.locator("#savedList li").count() == 1
    p.click("#pClose")
    p.click("[data-view=search]")
    rating = p.locator("#resultList .thumbs").first
    for action, label in [
        ("like", "Liked"),
        ("pass", "Disliked"),
        ("pass", ""),
        ("like", "Liked"),
    ]:
        rating.locator(f"[data-t={action}]").click()
        assert rating.locator(".ratingState").text_content() == label
    assert p.evaluate("""async()=>{
      const a=[{key:"artist one",name:"Artist One"}];
      const good=await test.readFeedback("I loved Artist One and loved the guitar",a);
      const bad=await test.readFeedback("no Artist One, too slow",a);
      const neutral=await test.readFeedback("Artist One",a);
      return good.prefer.has("artist one") && !good.ban.size && good.adj.some(x=>x.z>0)
        && bad.ban.has("artist one") && bad.adj.some(x=>x.z<0) && !neutral.ban.size;
    }""")
    assert p.evaluate('JSON.parse(localStorage["crate.taste"]).likes.length') == 1
    events = p.evaluate('JSON.parse(localStorage["crate.learning.v1"]).events')
    assert len(events) == 1 and events[0]["y"] == 1 and len(events[0]["x"]) == 11
    p.click("[data-view=library]")
    p.click("#tasteDNA > summary")
    assert not p.is_checked("#dnaImplicit")
    p.check("#dnaPause")
    assert rating.locator("[data-t=like]").is_disabled()
    p.uncheck("#dnaPause")
    p.evaluate("test.clue(1)")
    assert p.locator("#dnaCount").text_content() == "1"
    p.check("#dnaImplicit")
    p.evaluate("test.clue(0); test.clue(1); test.clue(1)")
    assert p.locator("#dnaCount").text_content() == "2"
    with p.expect_download() as download:
        p.click("#dnaExport")
    profile = json.loads(download.value.path().read_text())
    assert profile["events"][0]["target"] == [1, 0]
    p.click("#tasteDNA > summary")

    p.click("[data-view=playlist]")
    p.click("[data-pltab=file]")
    p.set_input_files(
        "#plFile",
        {
            "name": "tracks.csv",
            "mimeType": "text/csv",
            "buffer": b"Track Name,Artist Name(s)\nTrack 0,Artist 0\nTrack 1,Artist 1\nTrack 2,Artist 2",
        },
    )
    assert p.evaluate("async()=> (await test.loadPlaylist({})).ids.length") == 3
    assert p.evaluate(
        '["up","down","smooth"].every(arc=>new Set(test.flowOrder([...test.songs.values()],arc)).size===12)'
    )
    p.click("[data-view=radar]")
    p.click("#radarBtn")
    p.wait_for_function('!document.querySelector("#radarBtn").disabled')
    p.click("[data-view=library]")
    print("feedback, CSV matching, sequencing and radar offline completed")
    with p.expect_download() as info:
        p.click("#exportLib")
    assert len(json.loads(info.value.path().read_text())["songs"]) == 12
    p.reload()
    p.wait_for_function("test.songs.size===12")
    print("ranking, playback, queue, navigation, export and IndexedDB passed", errors)
    assert not errors

    p.click("#historyTools summary")
    with p.expect_download() as history:
        p.click("#exportHistory")
    report = json.loads(history.value.path().read_text())
    assert set(report) == {"artistCounts", "lists"}
    assert len(report["lists"]) == 1
    assert len(report["lists"][0]["tracks"]) == 10
    assert set(report["lists"][0]["tracks"][0]) == {"artist", "title"}
    p.click("#clearRecent")
    p.click("[data-view=search]")
    assert p.evaluate("""async()=>{
      const example={id:"a1",title:"Eddie Bauer",artist:"Example Band"};
      const duplicate={...example,id:"b1",title:"Eddie Bauer (Remastered)"};
      const other={...example,id:"a2",title:"Another song"};
      const tracks=[example,duplicate,other];
      const emb=btoa(String.fromCharCode(...new Uint8Array(new Float32Array([1,0]).buffer)));
      await test.importData({songs:tracks.map(s=>({...s,emb}))});
      const run=async()=>test.pickArtists(new Float32Array([1,0]),new Set(),new Set(),undefined,null,new Set(),30);
      const matched=async()=> (await run()).groups.find(g=>g.key==="example band");
      if ((await matched()).songs.length!==2) throw Error("Duplicate");
      const st={};
      test.rememberList(st,"playlist",[example]);
      test.rememberList(st,"playlist",[example]);
      if (JSON.parse(localStorage["crate.recentLists"]).length!==1) throw Error("Redraw");
      for(let i=0;i<20;i++){
        const result=await matched();
        if(i<5 && result) throw Error("Repeated artist "+i);
        if(i>=5 && (!result || result.songs.length!==1 || result.songs[0].s.id!=="a2")) throw Error("Repeated title "+i);
        test.rememberList({},"discover",[{artist:"Extra "+i,title:"Example"}]);
      }
      if ((await matched()).songs.length!==2) throw Error("Expiry");
      test.tasteMark(example,"pass");
      if (!test.blocked(duplicate) || test.blocked(other)) throw Error("Dislike");
      test.renderResults(await run());
      return true;
    }""")
    p.locator('[data-artist="example band"]').first.click()
    p.reload()
    p.wait_for_function("test.songs.size===15")
    assert p.evaluate('test.blocked(test.songs.get("a2"))')
    p.click("[data-view=library]")
    if not p.locator("#historyTools").evaluate("el=>el.open"):
        p.click("#historyTools summary")
    p.click('#hiddenPicks button[aria-label="Restore example band"]')
    assert p.evaluate(
        '!test.blocked(test.songs.get("a2")) && test.blocked(test.songs.get("b1"))'
    )
    p.click('#hiddenPicks button[aria-label*="Eddie Bauer"]')
    assert p.evaluate('!test.blocked(test.songs.get("b1"))')
    assert not errors, errors
    print(
        "Cooldowns, cross-provider duplicates, restore, reload and history export passed"
    )
    p.click("[data-view=playlist]")
    p.evaluate("test.offlinePlaylist()")
    p.wait_for_selector("#freshList")
    assert not p.locator("#resumeList").is_visible()
    assert p.inner_text("#freshList") == "Generate recommendations"
    assert "No recommendations saved" in p.inner_text("#sessionHint")
    p.click("#freshList")
    p.wait_for_function("document.querySelectorAll('#savedLists button').length===1")
    assert p.locator("#resumeList").is_visible()
    assert p.inner_text("#freshList") == "Start fresh"
    first = p.locator("#plList .t").all_text_contents()
    assert first == ["Track 3", "Track 4"]
    p.fill("#fbTextP", "more guitar")
    p.click("[data-fbgo][data-kind=playlist]")
    p.wait_for_function("document.querySelectorAll('#savedLists button').length===2")
    latest = p.locator("#plList .t").all_text_contents()
    assert latest == ["Track 5", "Track 6"]
    p.fill("#fbTextP", "slower")
    p.reload()
    p.click("#resumeList")
    p.wait_for_selector("#plList .t")
    assert p.locator("#plList .t").all_text_contents() == latest
    assert p.input_value("#fbTextP") == "slower"
    p.click("#listHistory summary")
    p.locator("#savedLists button").last.click()
    p.wait_for_function("document.querySelector('#fbTextP').value==='more guitar'")
    assert p.locator("#plList .t").all_text_contents() == first
    assert p.locator("#savedLists button").count() == 2
    assert not errors, errors
    print("Fresh start, refinement, resume, drafts and history passed")
    p.evaluate("test.offlinePlaylist()")
    p.click("#plMore")
    p.wait_for_function("document.querySelectorAll('#savedLists button').length===3")
    p.click("[data-view=library]")
    p.click("#clearLib")
    p.click("#clearLib")
    p.wait_for_function(
        "document.querySelector('#lastPlaylist').classList.contains('hidden')"
    )
    p.wait_for_function("document.querySelector('#clearStatus').textContent === 'Library and saved playlists cleared.'")
    p.wait_for_function("document.querySelector('#libStat').textContent.startsWith('No songs yet')")
    p.reload()
    p.click("[data-view=playlist]")
    p.wait_for_function("!!window.test")
    # Saved sessions load asynchronously after a reload; wait for that before checking.
    p.wait_for_function("document.querySelector('#lastPlaylist').classList.contains('hidden')")
    assert not p.locator("#lastPlaylist").is_visible()
    assert not p.evaluate(
        "Object.keys(localStorage).some(k=>k.startsWith('crate.draft.'))"
    )
    assert not errors, errors
    print("More after resume and clearing sessions passed")
    p.click("[data-view=search]")
    p.set_viewport_size({"width": 320, "height": 844})
    assert p.evaluate("test.depthTest(true)") == [1, 9, "Song 1", True, "Song 6"]
    assert p.evaluate("document.documentElement.scrollWidth <= innerWidth")
    assert p.evaluate("test.depthTest(false)")[:3] == [1, 9, "Song 6"]
    assert not errors, errors
    print("Catalog reuse, sixth-track promotion, stable focus and mobile results passed")

    assert p.evaluate("test.votes()") == [2, ["Shared", "Solo"]]
    scores = p.evaluate("test.quality()")
    assert scores["neutral"] == scores["unrelated"] == 0, scores
    assert min(scores["liked"], scores["passed"], scores["positive"]) > 0, scores
    assert scores["negative"] < 0 and scores["error"] < 1e-9, scores
    p.locator(".focusOptions button").first.click()
    p.select_option("#focusTraits select", "1")
    p.select_option("#focusTraits select", "3")
    assert p.locator(".focusOptions [aria-pressed=true]").count() == 3
    assert p.locator("#focusTraits select").is_disabled()
    p.locator(".focusOptions [aria-pressed=true]").first.click()
    assert p.locator("#focusTraits select").is_enabled()
    assert p.evaluate("document.documentElement.scrollWidth <= innerWidth")
    assert not errors, errors
    print("Contextual ratings, focus controls and nearest-song equivalence passed")

    p.reload()
    p.wait_for_function("!!window.test && !document.querySelector('#tasteDNA').classList.contains('hidden')")
    p.click("[data-view=library]")
    p.click("#tasteDNA > summary")
    assert p.is_checked("#dnaImplicit")
    assert p.evaluate("document.documentElement.scrollWidth <= innerWidth")
    p.click("#dnaActivity summary")
    p.locator("#dnaList button").first.click()
    p.once("dialog", lambda dialog: dialog.accept())
    p.click("#dnaReset")
    assert p.evaluate('JSON.parse(localStorage["crate.learning.v1"]).events.length') == 0
    assert p.evaluate('JSON.parse(localStorage["crate.taste"]).likes.length') == 0
    assert not errors, errors
    print("Adaptive recording, reversal, profile export, pause, reload, deletion and reset passed")

    p.reload()
    p.wait_for_function("!!window.test")
    p.click("[data-view=search]")
    p.evaluate("test.autoFixture()")
    p.fill("#libSearch", "Alpha")
    p.locator("#suggest [role=option]").first.click()
    p.wait_for_selector("#resultList .drow")
    assert p.evaluate("runs") == [["Alpha"]]
    p.check("#buildBlend")
    p.fill("#libSearch","Beta")
    p.press("#libSearch","ArrowDown")
    p.press("#libSearch","Enter")
    p.wait_for_function("document.querySelector('#stopPick').classList.contains('hidden')")
    assert p.evaluate("runs.length") == 1
    p.click("#find")
    p.wait_for_function("runs.length===2")
    assert p.evaluate("runs[1]") == ["Alpha","Beta"]
    p.uncheck("#buildBlend")
    p.fill("#libSearch","Gamma")
    p.locator("#suggest [role=option]").first.click()
    p.click("#stopPick")
    p.wait_for_timeout(400)
    assert p.evaluate("runs.length") == 2
    assert not errors, errors
    print("One-tap selection, manual blend and cancellation passed")

# Run the independent phone path with a fresh profile.
subprocess.run([sys.executable, str(root / "tests/phone.py")], check=True)
