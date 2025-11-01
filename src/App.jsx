import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Box, Button, Code, Flex, HStack, Input, Spacer, Tab, TabList, TabPanel,
  TabPanels, Tabs, Textarea, Tag, Text, VStack, useToast, Select, Divider, Badge
} from '@chakra-ui/react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

export default function App() {
  const [repoPath, setRepoPath] = useState('');
  const [connected, setConnected] = useState(false);
  const [events, setEvents] = useState([]);
  const [status, setStatus] = useState(null);

  // commits
  const [commits, setCommits] = useState([]);
  const [selectedCommit, setSelectedCommit] = useState('');
  const [commitScope, setCommitScope] = useState('current');

  // LLM
  const [llmModel, setLlmModel] = useState('qwen2.5-coder:7b-instruct');
  const [llmText, setLlmText] = useState('');
  const [llmOut, setLlmOut] = useState('');

  // Fixes
  const [fixes, setFixes] = useState([]);
  const [selectedStub, setSelectedStub] = useState('');
  const [preview, setPreview] = useState(null);

  // Patches
  const [patches, setPatches] = useState([]);
  const [selPatch, setSelPatch] = useState('');
  const [patchText, setPatchText] = useState('');
  const [patchValid, setPatchValid] = useState(null);

  const toast = useToast();
  const wsRef = useRef(null);

  useEffect(() => {
    const ws = new WebSocket(`${location.origin.replace('http','ws')}/ws`);
    wsRef.current = ws;
    ws.onopen = () => setConnected(true);
    ws.onclose = () => setConnected(false);
    ws.onmessage = (e) => {
      try {
        const msg = JSON.parse(e.data);
        setEvents(prev => [...prev.slice(-499), msg]);
        if (['headMove','index','commit','opStatus','stash'].includes(msg.type)) {
          fetchStatus();
          loadCommits();
          loadFixes();
          loadPatches();
        }
      } catch {}
    };
    return () => ws.close();
  }, []);

  const fetchStatus = async () => {
    const r = await fetch(`/api/status`);
    setStatus(await r.json());
  };

  const watchRepo = async () => {
    if (!repoPath) return;
    const r = await fetch(`/api/watch`, {
      method: 'POST',
      headers: { 'Content-Type':'application/json' },
      body: JSON.stringify({ repoPath })
    });
    const j = await r.json();
    if (!j.ok) toast({ title:'Watch error', description:j.error, status:'error' });
    else {
      toast({ title:'Watching repo', description:j.repoPath, status:'success' });
      fetchStatus(); loadCommits(); loadFixes(); loadPatches();
    }
  };

  const loadCommits = async () => {
    const r = await fetch(`/api/commits?limit=30&scope=${commitScope}`);
    const j = await r.json();
    setCommits(j.all || []);
    if (j.all?.[0]?.hash) setSelectedCommit(j.all[0].hash);
  };
  useEffect(() => { fetchStatus(); }, []);
  useEffect(() => { loadCommits(); }, [commitScope]);

  const niceUp = (up) => up ? `↑${up.ahead} ↓${up.behind}` : 'no upstream';
  const getStagedDiff = async () => (await (await fetch(`/api/diff-staged`)).text());
  const getCommitDiff = async (sha) => (await (await fetch(`/api/diff/${sha}`)).text());

  async function sendToLLM(text, {mode='terse', source='custom'} = {}) {
    const r = await fetch(`/api/llm`, {
      method: 'POST',
      headers: {'Content-Type':'application/json'},
      body: JSON.stringify({ prompt: text, model: llmModel, source, repoName: status?.repoPath || 'local-repo', mode })
    });
    const j = await r.json();
    if (!j.ok) throw new Error(j.error || 'LLM error');
    return j.text;
  }
  const onReviewStaged = async (opts={}) => {
    const diff = await getStagedDiff();
    if (!diff.trim()) return toast({ title: 'No staged changes', status: 'info' });
    setLlmOut('_Reviewing staged…_');
    setLlmOut(await sendToLLM(`Review this diff:\n\n${diff}`, { ...opts, source: 'staged-diff' }));
  };
  const onReviewCommit = async (opts={}) => {
    if (!selectedCommit) return;
    const diff = await getCommitDiff(selectedCommit);
    setLlmOut('_Reviewing commit…_');
    setLlmOut(await sendToLLM(`Review commit ${selectedCommit}:\n\n${diff}`, { ...opts, source: `commit:${selectedCommit}` }));
  };

  // Fixes
  const loadFixes = async () => {
    const r = await fetch('/api/fixes');
    const j = await r.json();
    setFixes(j.items || []);
    if (j.items?.[0]?.stub) setSelectedStub(j.items[0].stub);
  };
  const previewStub = async () => {
    if (!selectedStub) return;
    const r = await fetch('/api/fixes/apply', {
      method: 'POST',
      headers: { 'Content-Type':'application/json' },
      body: JSON.stringify({ stub: selectedStub, apply: false, backup: false })
    });
    const j = await r.json();
    if (!j.ok) return toast({ title:'Preview error', description:j.error, status:'error' });
    setPreview(j.result);
  };
  const applyStub = async () => {
    if (!selectedStub) return;
    const r = await fetch('/api/fixes/apply', {
      method: 'POST',
      headers: { 'Content-Type':'application/json' },
      body: JSON.stringify({ stub: selectedStub, apply: true, backup: true })
    });
    const j = await r.json();
    if (!j.ok) return toast({ title:'Apply error', description:j.error, status:'error' });
    toast({ title:'Applied', description:j.result.target, status:'success' });
    setPreview(j.result);
  };
  const applyAll = async () => {
    const r = await fetch('/api/fixes/apply-all', {
      method: 'POST',
      headers: { 'Content-Type':'application/json' },
      body: JSON.stringify({ apply: true, backup: true })
    });
    const j = await r.json();
    if (!j.ok) return toast({ title:'Apply all error', description:j.error, status:'error' });
    toast({ title:'Applied all', description:`${(j.results||[]).length} files`, status:'success' });
    setPreview(null);
  };

  // Patches
  async function loadPatches(){
    const r = await fetch('/api/patches');
    const j = await r.json();
    if (j.ok) {
      setPatches(j.items || []);
      if ((j.items||[]).length && !selPatch) setSelPatch(j.items[0].name);
    }
  }
  async function readPatch(name){
    if (!name) return;
    const r = await fetch(`/api/patches/read?name=${encodeURIComponent(name)}`);
    const j = await r.json();
    if (j.ok) { setPatchText(j.text || ''); setPatchValid(j.valid || {ok:false}); }
  }
  async function applyPatch(){
    if (!selPatch) return;
    const r = await fetch('/api/patches/apply', {
      method:'POST', headers:{'Content-Type':'application/json'},
      body: JSON.stringify({ name: selPatch })
    });
    const j = await r.json();
    if (j.ok && j.applied) { toast({title:'Patch applied', status:'success'}); }
    else { toast({title:'Apply failed', description:j.error||'invalid', status:'error'}); }
  }
  useEffect(()=>{ loadPatches(); }, []);
  useEffect(()=>{ readPatch(selPatch); }, [selPatch]);

  return (
      <Flex direction="column" h="100vh">
        <TopBar
            connected={connected}
            status={status}
            niceUp={niceUp}
            repoPath={repoPath}
            setRepoPath={setRepoPath}
            watchRepo={watchRepo}
            refresh={async ()=>{ await fetchStatus(); await loadCommits(); await loadFixes(); await loadPatches(); }}
        />
        <Tabs isFitted variant="enclosed" h="100%">
          <TabList>
            <Tab>Live Feed</Tab>
            <Tab>LLM</Tab>
            <Tab>Fixes</Tab>
            <Tab>Patches</Tab>
          </TabList>
          <TabPanels h="100%">

            {/* Live Feed */}
            <TabPanel h="calc(100vh - 140px)" overflow="auto">
              <EventsList events={events}/>
            </TabPanel>

            {/* LLM */}
            <TabPanel h="calc(100vh - 140px)" p={0}>
              <Flex h="100%" gap={4} p={4}>
                <VStack align="stretch" spacing={3} w="45%">
                  <HStack>
                    <Button onClick={() => onReviewStaged({mode:'terse'})}>Review Staged</Button>
                    <Select value={commitScope} onChange={e => setCommitScope(e.target.value)} w="44">
                      <option value="current">Current branch</option>
                      <option value="local">Local-only (ahead)</option>
                      <option value="remote">All remotes</option>
                    </Select>
                    <Select value={selectedCommit} onChange={e => setSelectedCommit(e.target.value)} w="sm">
                      {commits.map(c => (<option key={c.hash} value={c.hash}>{c.hash.slice(0,7)} — {c.message}</option>))}
                    </Select>
                    <Button onClick={() => onReviewCommit({mode:'terse'})}>Review Commit</Button>
                    <Spacer/>
                    <Input value={llmModel} onChange={e=>setLlmModel(e.target.value)} w="xs"/>
                  </HStack>
                  <Textarea value={llmText} onChange={(e)=>setLlmText(e.target.value)} placeholder="Custom prompt" rows={12} fontFamily="mono" />
                  <HStack>
                    <Button onClick={async ()=>{ setLlmOut('_Sending…_'); setLlmOut(await sendToLLM(llmText, {mode:'terse'})); }}>Send (SHORT)</Button>
                    <Button variant="outline" onClick={()=>setLlmText('')}>Clear</Button>
                  </HStack>
                  <Divider/>
                  <HStack>
                    <Button variant="outline" onClick={() => onReviewStaged({mode:'diff-only'})}>Patch Only</Button>
                  </HStack>
                </VStack>

                <Box w="55%" p={0} overflow="auto">
                  <Card>
                    <ReactMarkdown
                        remarkPlugins={[remarkGfm]}
                        components={{
                          h2: ({children}) => <H2>{children}</H2>,
                          table: ({children}) => <TableWrap>{children}</TableWrap>,
                          th: ({children}) => <TH>{children}</TH>,
                          td: ({children}) => <TD>{children}</TD>,
                          code({inline, children, ...props}) {
                            if (inline) return <Code {...props}>{children}</Code>;
                            return (
                                <Box as="pre" p={3} overflowX="auto" borderRadius="md" bg="blackAlpha.700" my={2}>
                                  <Code whiteSpace="pre" width="100%" display="block">{children}</Code>
                                </Box>
                            );
                          }
                        }}
                    >
                      {llmOut || '_LLM results (Markdown) will appear here…_'}
                    </ReactMarkdown>
                  </Card>
                </Box>
              </Flex>
            </TabPanel>

            {/* Fixes */}
            <TabPanel h="calc(100vh - 140px)" p={0}>
              <Flex h="100%" gap={4} p={4}>
                <VStack align="stretch" spacing={3} w="40%">
                  <H2>Sidecar fixes (.cg-fixes)</H2>
                  <HStack>
                    <Button onClick={loadFixes}>Reload</Button>
                    <Button onClick={applyAll} variant="outline">Apply All (backup)</Button>
                  </HStack>
                  <Select size="sm" value={selectedStub} onChange={e=>setSelectedStub(e.target.value)} title="Choose a stub">
                    {fixes.map(f => (<option key={f.stub} value={f.stub}>{f.display}</option>))}
                  </Select>
                  <HStack>
                    <Button onClick={previewStub}>Preview</Button>
                    <Button onClick={applyStub} colorScheme="green">Apply</Button>
                  </HStack>
                  {selectedStub ? (
                      <Text fontSize="sm" opacity={0.7}>
                        File: <Badge>{selectedStub}</Badge>
                      </Text>
                  ) : <Text>No stubs found.</Text>}
                </VStack>

                <Box w="60%" p={0} overflow="auto">
                  <Card>
                    <H2>Preview</H2>
                    {preview ? (
                        <Box>
                          <Text mb={2} fontSize="sm" opacity={0.8}>Target: {preview.target}</Text>
                          <DiffView before={preview.before || ''} after={preview.after || ''}/>
                        </Box>
                    ) : (
                        <Text opacity={0.7}>Select a stub and click Preview.</Text>
                    )}
                  </Card>
                </Box>
              </Flex>
            </TabPanel>

            {/* Patches */}
            <TabPanel h="calc(100vh - 140px)" p={0}>
              <Flex h="100%" gap={4} p={4}>
                <VStack align="stretch" spacing={3} w="40%">
                  <H2>LLM patches (.cg/patches)</H2>
                  <HStack>
                    <Button onClick={loadPatches}>Reload</Button>
                    <Select size="sm" value={selPatch} onChange={e=>setSelPatch(e.target.value)} w="full">
                      {patches.map(p => (
                          <option key={p.name} value={p.name}>
                            {p.name} — {Math.round(p.size/1024)} KB
                          </option>
                      ))}
                    </Select>
                  </HStack>
                  <HStack>
                    <Tag colorScheme={patchValid?.ok ? 'green':'red'}>
                      {patchValid?.ok ? 'Valid (git apply --check PASS)' : 'Invalid'}
                    </Tag>
                    <Spacer/>
                    <Button colorScheme="green" onClick={applyPatch} isDisabled={!patchValid?.ok}>Apply</Button>
                  </HStack>
                </VStack>

                <Box w="60%" p={0} overflow="auto">
                  <Card>
                    <H2>Preview</H2>
                    <Box as="pre" p={3} overflowX="auto" borderRadius="md" bg="blackAlpha.700">
                      <Code whiteSpace="pre" display="block">
                        {patchText || '(no patch)'}
                      </Code>
                    </Box>
                  </Card>
                </Box>
              </Flex>
            </TabPanel>

          </TabPanels>
        </Tabs>
      </Flex>
  );
}

/* ---------- Simple colored unified diff for Fixes preview ---------- */
function DiffView({ before, after }) {
  const linesA = useMemo(() => before.split(/\r?\n/), [before]);
  const linesB = useMemo(() => after.split(/\r?\n/), [after]);
  const ops = useMemo(() => diffLines(linesA, linesB), [linesA, linesB]);
  let aNum = 0, bNum = 0;
  return (
      <Box fontFamily="mono" fontSize="sm" border="1px solid" borderColor="whiteAlpha.300" rounded="md" overflow="hidden">
        {ops.map((op, i) => {
          if (op.type === 'eq') {
            return op.lines.map((t, j) => {
              aNum++; bNum++;
              return <DiffRow key={`${i}-${j}`} a={aNum} b={bNum} text={t} kind="eq"/>;
            });
          }
          if (op.type === 'del') {
            return op.lines.map((t, j) => {
              aNum++;
              return <DiffRow key={`${i}-${j}`} a={aNum} b="" text={t} kind="del"/>;
            });
          }
          return op.lines.map((t, j) => {
            bNum++;
            return <DiffRow key={`${i}-${j}`} a="" b={bNum} text={t} kind="add"/>;
          });
        })}
      </Box>
  );
}

function DiffRow({ a, b, text, kind }) {
  const bg = kind === 'add' ? 'green.900' : kind === 'del' ? 'red.900' : 'transparent';
  const fg = kind === 'eq' ? 'inherit' : 'green.200';
  const fgDel = 'red.200';
  return (
      <HStack spacing={0} align="stretch">
        <Box w="56px" px={2} textAlign="right" bg="blackAlpha.600" opacity={0.8}>{a || ''}</Box>
        <Box w="56px" px={2} textAlign="right" bg="blackAlpha.600" opacity={0.8}>{b || ''}</Box>
        <Box flex="1" px={3} bg={bg}>
          <Code whiteSpace="pre-wrap" display="block" color={kind==='del'?fgDel:fg}>
            {(kind==='add' ? '+ ' : kind==='del' ? '- ' : '  ') + (text || ' ')}
          </Code>
        </Box>
      </HStack>
  );
}

// naive LCS-based line diff
function diffLines(a, b) {
  const n = a.length, m = b.length;
  const dp = Array.from({length:n+1}, ()=>Array(m+1).fill(0));
  for (let i=1;i<=n;i++) for (let j=1;j<=m;j++) dp[i][j] = a[i-1]===b[j-1] ? dp[i-1][j-1]+1 : Math.max(dp[i-1][j], dp[i][j-1]);
  const ops = [];
  let i=n, j=m;
  while (i>0 || j>0) {
    if (i>0 && j>0 && a[i-1]===b[j-1]) {
      const lines = [];
      while (i>0 && j>0 && a[i-1]===b[j-1]) { lines.unshift(a[i-1]); i--; j--; }
      ops.unshift({ type:'eq', lines });
    } else if (j>0 && (i===0 || dp[i][j-1] >= dp[i-1][j])) {
      const lines = [b[j-1]]; j--;
      while (j>0 && (i===0 || dp[i][j-1] >= dp[i-1][j])) { if (i>0 && a[i-1]===b[j-1]) break; lines.unshift(b[j-1]); j--; }
      ops.unshift({ type:'add', lines });
    } else {
      const lines = [a[i-1]]; i--;
      while (i>0 && (j===0 || dp[i-1][j] > dp[i][j-1])) { if (j>0 && a[i-1]===b[j-1]) break; lines.unshift(a[i-1]); i--; }
      ops.unshift({ type:'del', lines });
    }
  }
  return ops;
}

/* ---------- UI helpers ---------- */
function Card({children}) { return <Box bg="gray.800" border="1px solid" borderColor="whiteAlpha.200" rounded="xl" p={5} shadow="sm">{children}</Box>; }
function H2({children}) { return <Text fontSize="xl" fontWeight="bold" mt={1} mb={2}>{children}</Text>; }
function TableWrap({children}) { return <Box overflowX="auto" my={2}><Box as="table" width="100%" borderCollapse="separate" borderSpacing="0">{children}</Box></Box>; }
function TH({children}) { return <Box as="th" textAlign="left" p={2} bg="whiteAlpha.200" fontWeight="bold" borderBottom="1px solid" borderColor="whiteAlpha.300">{children}</Box>; }
function TD({children}) { return <Box as="td" p={2} borderBottom="1px solid" borderColor="whiteAlpha.200">{children}</Box>; }

function TopBar({ connected, status, niceUp, repoPath, setRepoPath, watchRepo, refresh }) {
  return (
      <HStack p={3} borderBottom="1px solid" borderColor="whiteAlpha.200">
        <Tag colorScheme={connected ? 'green' : 'red'}>WS {connected ? 'connected' : 'disconnected'}</Tag>
        <Text fontSize="sm">{status?.repoPath ? `Repo: ${status.repoPath}` : 'No repo configured'}</Text>
        <Spacer/>
        <HStack>
          <Input placeholder="C:\\Users\\Admin\\repo  or  /home/you/repo" value={repoPath} onChange={e=>setRepoPath(e.target.value)} w="lg"/>
          <Button onClick={watchRepo}>Watch</Button>
          <Button variant="outline" onClick={refresh}>Refresh</Button>
        </HStack>
        <Spacer/>
        {status && (
            <HStack>
              <Tag>branch: {status.branch || '-'}</Tag>
              <Tag>head: {status.head ? status.head.slice(0,7) : '-'}</Tag>
              <Tag>{niceUp(status.upstream)}</Tag>
            </HStack>
        )}
      </HStack>
  );
}

function EventsList({ events }) {
  const rows = useMemo(() => [...events].reverse(), [events]);
  return (
      <VStack align="stretch" spacing={2}>
        {rows.map((e, i) => (
            <Box key={i} p={3} bg="whiteAlpha.100" rounded="md">
              <HStack>
                <Tag colorScheme={colorFor(e.type)}>{e.type}</Tag>
                <Text fontSize="xs" opacity={0.7}>{new Date(e.ts).toLocaleTimeString()}</Text>
              </HStack>
              <Box mt={2}>
                <Code whiteSpace="pre-wrap" width="full" display="block">
                  {pretty(e)}
                </Code>
              </Box>
            </Box>
        ))}
      </VStack>
  );
}
function colorFor(t) { switch (t) { case 'index': return 'yellow'; case 'headMove': return 'green'; case 'commit': return 'blue'; case 'opStatus': return 'purple'; case 'stash': return 'orange'; default: return 'gray'; } }
function pretty(e) {
  if (e.type === 'headMove') {
    const { head, branch, upstream } = e.payload || {};
    const up = upstream ? `↑${upstream.ahead} ↓${upstream.behind}` : 'no upstream';
    return `HEAD moved\nbranch: ${branch}\nhead: ${head}\nupstream: ${up}`;
  }
  if (e.type === 'index') return e.payload?.staged || '(no staged changes)';
  if (e.type === 'commit') return `commit ${e.payload.sha}\n` + (e.payload.files || []).join('\n');
  return JSON.stringify(e.payload, null, 2);
}
