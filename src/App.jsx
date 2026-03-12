import { useState, useCallback } from 'react';

const CUSTOM_OBJECT_TYPE = '0-410';
const ENGAGEMENTS_PIPELINE_ID = '821326136';

async function apiFetch(path, opts = {}) {
  const res = await fetch(`/api/hubspot${path}`, {
    method: opts.method || 'GET',
    headers: { 'Content-Type': 'application/json' },
    body: opts.body,
  });
  if (!res.ok) throw new Error(`API ${res.status}: ${await res.text()}`);
  return res.json();
}

async function fetchAllTargets() {
  let all = [];
  let after = undefined;
  while (true) {
    const params = new URLSearchParams({
      limit: '100',
      properties: 'target_name,hs_course_name,hubspot_owner_id,hs_pipeline_stage',
    });
    if (after) params.set('after', after);
    const data = await apiFetch(`/crm/v3/objects/${CUSTOM_OBJECT_TYPE}?${params}`);
    all = all.concat(data.results || []);
    if (data.paging?.next?.after) {
      after = data.paging.next.after;
    } else {
      break;
    }
  }
  return all;
}

async function batchReadAssociations(fromType, toType, ids) {
  const map = new Map();
  for (let i = 0; i < ids.length; i += 100) {
    const batch = ids.slice(i, i + 100);
    try {
      const data = await apiFetch(`/crm/v4/associations/${fromType}/${toType}/batch/read`, {
        method: 'POST',
        body: JSON.stringify({ inputs: batch.map(id => ({ id })) }),
      });
      for (const item of data.results || []) {
        const fromId = String(item.from?.id);
        const toIds = (item.to || []).map(t => String(t.toObjectId));
        map.set(fromId, [...(map.get(fromId) || []), ...toIds]);
      }
    } catch (e) {
      console.warn('Association batch failed:', e.message);
    }
  }
  return map;
}

async function fetchOwners() {
  try {
    const data = await apiFetch('/crm/v3/owners?limit=500');
    const map = {};
    for (const o of data.results || []) {
      map[o.id] = `${o.firstName || ''} ${o.lastName || ''}`.trim() || o.email || o.id;
    }
    return map;
  } catch {
    return {};
  }
}

export default function App() {
  const [status, setStatus] = useState('');
  const [loading, setLoading] = useState(false);
  const [results, setResults] = useState(null);
  const [error, setError] = useState(null);

  const runAudit = useCallback(async () => {
    setLoading(true);
    setError(null);
    setResults(null);

    try {
      // 1. Fetch targets
      setStatus('Fetching target records...');
      const rawTargets = await fetchAllTargets();
      setStatus(`Found ${rawTargets.length} targets. Fetching owners...`);

      // 2. Fetch owners
      const ownerMap = await fetchOwners();

      // 3. Fetch deal associations
      setStatus('Fetching deal associations...');
      const allIds = rawTargets.map(r => r.id);
      const dealAssocMap = await batchReadAssociations(CUSTOM_OBJECT_TYPE, 'deals', allIds);

      // 4. Collect all deal IDs
      const allDealIds = new Set();
      for (const ids of dealAssocMap.values()) {
        ids.forEach(id => allDealIds.add(id));
      }

      // 5. Fetch deal details (name + pipeline)
      setStatus(`Fetching details for ${allDealIds.size} deals...`);
      const dealDetails = {};
      const dealIdArr = [...allDealIds];
      for (let i = 0; i < dealIdArr.length; i += 100) {
        const batch = dealIdArr.slice(i, i + 100);
        try {
          const data = await apiFetch('/crm/v3/objects/deals/batch/read', {
            method: 'POST',
            body: JSON.stringify({
              inputs: batch.map(id => ({ id })),
              properties: ['dealname', 'pipeline'],
            }),
          });
          for (const rec of data.results || []) {
            dealDetails[rec.id] = {
              name: rec.properties.dealname || `Deal ${rec.id}`,
              pipeline: rec.properties.pipeline || 'unknown',
              isEngagements: rec.properties.pipeline === ENGAGEMENTS_PIPELINE_ID,
            };
          }
        } catch (e) {
          console.warn('Batch read deals failed:', e.message);
        }
      }

      // 6. Find targets with non-engagements deals
      setStatus('Analyzing...');
      const flagged = [];

      for (const obj of rawTargets) {
        const p = obj.properties;
        const targetDealIds = dealAssocMap.get(String(obj.id)) || [];
        const nonEngDeals = targetDealIds
          .map(did => ({ id: did, ...dealDetails[did] }))
          .filter(d => d.pipeline && !d.isEngagements);

        if (nonEngDeals.length > 0) {
          const ownerId = p.hubspot_owner_id || '';
          flagged.push({
            targetId: obj.id,
            targetName: p.target_name || p.hs_course_name || '(unnamed)',
            ownerName: ownerMap[ownerId] || 'Unassigned',
            totalDeals: targetDealIds.length,
            engagementsDeals: targetDealIds
              .filter(did => dealDetails[did]?.isEngagements)
              .map(did => dealDetails[did]?.name || did),
            nonEngDeals,
          });
        }
      }

      flagged.sort((a, b) => b.nonEngDeals.length - a.nonEngDeals.length);

      // Collect unique non-engagements pipeline IDs for summary
      const pipelineSummary = {};
      for (const row of flagged) {
        for (const d of row.nonEngDeals) {
          const pid = d.pipeline;
          if (!pipelineSummary[pid]) pipelineSummary[pid] = { count: 0, dealNames: new Set() };
          pipelineSummary[pid].count++;
          pipelineSummary[pid].dealNames.add(d.name);
        }
      }

      setResults({
        totalTargets: rawTargets.length,
        totalDeals: allDealIds.size,
        flagged,
        pipelineSummary,
      });
      setStatus('');
    } catch (e) {
      setError(e.message);
      setStatus('');
    } finally {
      setLoading(false);
    }
  }, []);

  return (
    <div className="min-h-screen bg-slate-50 p-8">
      <div className="max-w-6xl mx-auto">
        <div className="mb-8">
          <h1 className="text-2xl font-bold text-slate-900">Deal Pipeline Audit</h1>
          <p className="text-slate-500 text-sm mt-1">
            Finds target records (0-410) associated with deals outside the engagements pipeline
          </p>
        </div>

        <button
          onClick={runAudit}
          disabled={loading}
          className="px-6 py-3 bg-blue-600 text-white font-medium rounded-lg hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
        >
          {loading ? 'Running...' : 'Run Audit'}
        </button>

        {status && (
          <div className="mt-4 flex items-center gap-2">
            <div className="w-4 h-4 border-2 border-blue-500/30 border-t-blue-500 rounded-full animate-spin" />
            <span className="text-sm text-slate-600">{status}</span>
          </div>
        )}

        {error && (
          <div className="mt-4 bg-red-50 border border-red-200 rounded-lg p-4">
            <p className="text-red-700 text-sm font-medium">Error: {error}</p>
          </div>
        )}

        {results && (
          <div className="mt-6 space-y-6">
            {/* Summary */}
            <div className="grid grid-cols-3 gap-4">
              <div className="bg-white rounded-lg shadow-sm border p-4">
                <p className="text-xs text-slate-500 uppercase tracking-wider font-medium">Total Targets</p>
                <p className="text-2xl font-bold text-slate-900 mt-1">{results.totalTargets}</p>
              </div>
              <div className="bg-white rounded-lg shadow-sm border p-4">
                <p className="text-xs text-slate-500 uppercase tracking-wider font-medium">Total Deals</p>
                <p className="text-2xl font-bold text-slate-900 mt-1">{results.totalDeals}</p>
              </div>
              <div className={`bg-white rounded-lg shadow-sm border-l-4 p-4 ${
                results.flagged.length > 0 ? 'border-l-red-400' : 'border-l-green-400'
              }`}>
                <p className="text-xs text-slate-500 uppercase tracking-wider font-medium">Targets with Non-Engagements Deals</p>
                <p className={`text-2xl font-bold mt-1 ${
                  results.flagged.length > 0 ? 'text-red-600' : 'text-green-600'
                }`}>
                  {results.flagged.length}
                </p>
              </div>
            </div>

            {/* Pipeline breakdown */}
            {Object.keys(results.pipelineSummary).length > 0 && (
              <div className="bg-white rounded-lg shadow-sm border p-4">
                <h2 className="text-sm font-semibold text-slate-900 uppercase tracking-wider mb-3">Non-Engagements Pipelines Found</h2>
                <div className="space-y-2">
                  {Object.entries(results.pipelineSummary).map(([pid, info]) => (
                    <div key={pid} className="flex items-center justify-between text-sm">
                      <span className="text-slate-700">
                        Pipeline ID: <code className="bg-slate-100 px-1.5 py-0.5 rounded text-xs">{pid}</code>
                      </span>
                      <span className="text-slate-500">{info.count} target association{info.count !== 1 ? 's' : ''} across {info.dealNames.size} deal{info.dealNames.size !== 1 ? 's' : ''}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Flagged targets table */}
            {results.flagged.length > 0 && (
              <div className="bg-white rounded-lg shadow-sm border overflow-hidden">
                <div className="px-4 py-3 border-b">
                  <h2 className="text-sm font-semibold text-slate-900 uppercase tracking-wider">Flagged Targets</h2>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="border-b bg-slate-50">
                        <th className="text-left p-3 text-slate-600 font-medium text-xs uppercase">Target</th>
                        <th className="text-left p-3 text-slate-600 font-medium text-xs uppercase">Owner</th>
                        <th className="text-left p-3 text-slate-600 font-medium text-xs uppercase">Engagements Pipeline Deal(s)</th>
                        <th className="text-left p-3 text-slate-600 font-medium text-xs uppercase">Non-Engagements Deals</th>
                        <th className="text-left p-3 text-slate-600 font-medium text-xs uppercase">Pipeline ID</th>
                      </tr>
                    </thead>
                    <tbody>
                      {results.flagged.map(row => (
                        row.nonEngDeals.map((deal, i) => (
                          <tr key={`${row.targetId}-${deal.id}`} className="border-b border-slate-100 hover:bg-slate-50">
                            {i === 0 ? (
                              <>
                                <td className="p-3 font-medium text-slate-900" rowSpan={row.nonEngDeals.length}>
                                  <a
                                    href={`https://app.hubspot.com/contacts/${process.env.HUBSPOT_PORTAL_ID || ''}/record/${CUSTOM_OBJECT_TYPE}/${row.targetId}`}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="hover:text-blue-600 hover:underline"
                                  >
                                    {row.targetName}
                                  </a>
                                </td>
                                <td className="p-3 text-slate-600" rowSpan={row.nonEngDeals.length}>
                                  {row.ownerName}
                                </td>
                                <td className="p-3 text-slate-600" rowSpan={row.nonEngDeals.length}>
                                  {row.engagementsDeals.length > 0
                                    ? row.engagementsDeals.join(', ')
                                    : <span className="text-red-400 italic">None</span>
                                  }
                                </td>
                              </>
                            ) : null}
                            <td className="p-3 text-slate-700">{deal.name}</td>
                            <td className="p-3">
                              <code className="bg-red-50 text-red-700 px-1.5 py-0.5 rounded text-xs">{deal.pipeline}</code>
                            </td>
                          </tr>
                        ))
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {results.flagged.length === 0 && (
              <div className="bg-green-50 border border-green-200 rounded-lg p-6 text-center">
                <p className="text-green-800 font-medium">All clear — every target's deals are in the engagements pipeline.</p>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
