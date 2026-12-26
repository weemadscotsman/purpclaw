'use client';

import React, { useState, useRef } from 'react';
import { LineChart, Line, BarChart, Bar, PieChart, Pie, Cell,
  XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, Legend } from 'recharts';
import type { MissionData } from '../hooks/useMissionData';

type ChartType = 'table' | 'bar' | 'line' | 'pie';

interface Column {
  name: string;
  type: 'number' | 'string' | 'date';
  numericStats?: { min: number; max: number; mean: number; sum: number };
}

interface AnalysisResult {
  columns: string[];
  rows: Record<string, string>[];
  rowCount: number;
  columnStats: Column[];
  filename: string;
}

const NUMERIC_COLORS = ['#a78bfa','#34d399','#f472b6','#fbbf24','#60a5fa','#f87171'];

function inferType(values: string[]): 'number' | 'string' | 'date' {
  const sample = values.slice(0, 20);
  const numericCount = sample.filter(v => !isNaN(Number(v)) && v.trim() !== '').length;
  if (numericCount / sample.length > 0.8) return 'number';
  const dateCount = sample.filter(v => !isNaN(Date.parse(v)) && v.trim() !== '').length;
  if (dateCount / sample.length > 0.8) return 'date';
  return 'string';
}

function computeStats(values: string[]): Column {
  const col: Column = { name: '', type: 'string' };
  const nonEmpty = values.filter(v => v.trim() !== '');
  if (col.type === 'number') {
    const nums = nonEmpty.map(Number).filter(n => !isNaN(n));
    if (nums.length) {
      col.numericStats = {
        min: Math.min(...nums),
        max: Math.max(...nums),
        mean: nums.reduce((a, b) => a + b, 0) / nums.length,
        sum: nums.reduce((a, b) => a + b, 0),
      };
    }
  }
  return col;
}

function parseCSV(text: string, filename: string): AnalysisResult {
  const lines = text.split('\n').filter(l => l.trim());
  if (lines.length < 2) throw new Error('CSV needs header + at least 1 data row');

  // Split by comma, respecting potential quoted values
  const headers = splitCSVLine(lines[0]);
  const rows = lines.slice(1).map((line, i) => {
    const vals = splitCSVLine(line);
    const row: Record<string, string> = {};
    headers.forEach((h, i) => { row[h] = vals[i] || ''; });
    return row;
  });

  const columnStats: Column[] = headers.map(name => {
    const values = rows.map(r => r[name]);
    const type = inferType(values);
    const col: Column = { name, type };
    if (type === 'number') {
      const nums = values.filter(v => v.trim()).map(Number).filter(n => !isNaN(n));
      if (nums.length) {
        col.numericStats = {
          min: Math.min(...nums),
          max: Math.max(...nums),
          mean: parseFloat((nums.reduce((a, b) => a + b, 0) / nums.length).toFixed(2)),
          sum: parseFloat(nums.reduce((a, b) => a + b, 0).toFixed(2)),
        };
      }
    }
    return col;
  });

  return { columns: headers, rows, rowCount: rows.length, columnStats, filename };
}

function splitCSVLine(line: string): string[] {
  const result: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') { current += '"'; i++; }
      else inQuotes = !inQuotes;
    } else if (ch === ',' && !inQuotes) {
      result.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  result.push(current.trim());
  return result;
}

function StatCard({ label, value }: { label: string; value: string | number }) {
  return (
    <div style={{
      background: 'rgba(255,255,255,0.05)',
      border: '1px solid rgba(255,255,255,0.1)',
      borderRadius: 8,
      padding: '10px 14px',
      textAlign: 'center',
    }}>
      <div style={{ fontSize: 22, fontWeight: 700, color: '#a78bfa' }}>{value}</div>
      <div style={{ fontSize: 11, color: '#9ca3af', marginTop: 2 }}>{label}</div>
    </div>
  );
}

export function DataAnalysisPanel({ data }: { data: MissionData }) {
  const [result, setResult] = useState<AnalysisResult | null>(null);
  const [error, setError] = useState('');
  const [chartType, setChartType] = useState<ChartType>('table');
  const [xAxis, setXAxis] = useState('');
  const [yAxis, setYAxis] = useState('');
  const [loading, setLoading] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  function handleFile(f: File) {
    setLoading(true);
    setError('');
    const reader = new FileReader();
    reader.onload = (e) => {
      try {
        const text = e.target?.result as string;
        const res = parseCSV(text, f.name);
        setResult(res);
        // Auto-select first numeric col as Y, first string col as X
        const numericCols = res.columns.filter(c =>
          res.columnStats.find(s => s.name === c && s.type === 'number')
        );
        const stringCols = res.columns.filter(c =>
          res.columnStats.find(s => s.name === c && s.type === 'string')
        );
        if (numericCols[0]) setYAxis(numericCols[0]);
        if (stringCols[0]) setXAxis(stringCols[0]);
        else if (res.columns[0]) setXAxis(res.columns[0]);
      } catch (err: any) {
        setError(err.message);
      } finally {
        setLoading(false);
      }
    };
    reader.readAsText(f);
  }

  function buildChartData() {
    if (!result || !xAxis || !yAxis) return [];
    const colStat = result.columnStats.find(c => c.name === yAxis);
    if (!colStat || colStat.type !== 'number') {
      // Count occurrences for non-numeric Y
      const counts: Record<string, number> = {};
      result.rows.forEach(r => {
        const key = r[yAxis] || '(empty)';
        counts[key] = (counts[key] || 0) + 1;
      });
      return Object.entries(counts)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 20)
        .map(([name, value]) => ({ name, value }));
    }
    return result.rows
      .filter(r => r[xAxis] && r[yAxis] && !isNaN(Number(r[yAxis])))
      .slice(0, 50)
      .map(r => ({
        name: r[xAxis].length > 20 ? r[xAxis].slice(0, 20) + '…' : r[xAxis],
        value: parseFloat(r[yAxis]),
      }));
  }

  const chartData = buildChartData();
  const numericStats = result?.columnStats.find(c => c.name === yAxis);
  const pieData = chartData.slice(0, 6);

  return (
    <div style={{ padding: '16px', height: '100%', overflowY: 'auto', color: '#e5e7eb' }}>
      {/* Upload zone */}
      <div
        onClick={() => fileRef.current?.click()}
        onDragOver={e => e.preventDefault()}
        onDrop={e => {
          e.preventDefault();
          const f = e.dataTransfer.files[0];
          if (f) handleFile(f);
        }}
        style={{
          border: '2px dashed rgba(167,139,250,0.4)',
          borderRadius: 12,
          padding: '24px',
          textAlign: 'center',
          cursor: 'pointer',
          marginBottom: 16,
          background: 'rgba(167,139,250,0.05)',
          transition: 'background 0.2s',
        }}
      >
        <input
          ref={fileRef}
          type="file"
          accept=".csv"
          style={{ display: 'none' }}
          onChange={e => { const f = e.target.files?.[0]; if (f) handleFile(f); }}
        />
        <div style={{ fontSize: 32, marginBottom: 8 }}>📊</div>
        <div style={{ fontWeight: 600, color: '#a78bfa' }}>
          {loading ? 'Parsing…' : 'Drop CSV or click to upload'}
        </div>
        <div style={{ fontSize: 12, color: '#6b7280', marginTop: 4 }}>
          Automatically analyzes columns, types, and distributions
        </div>
      </div>

      {error && (
        <div style={{ color: '#f87171', background: 'rgba(248,113,113,0.1)', padding: '8px 12px', borderRadius: 6, marginBottom: 12, fontSize: 13 }}>
          ✗ {error}
        </div>
      )}

      {result && (
        <>
          {/* Stats row */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 8, marginBottom: 16 }}>
            <StatCard label="Rows" value={result.rowCount.toLocaleString()} />
            <StatCard label="Columns" value={result.columns.length} />
            <StatCard label="Y-axis" value={yAxis} />
            <StatCard
              label={numericStats?.type === 'number' ? 'Sum (Y)' : 'Unique (Y)'}
              value={
                numericStats?.type === 'number' && numericStats.numericStats
                  ? numericStats.numericStats.sum.toLocaleString()
                  : new Set(result.rows.map(r => r[yAxis])).size
              }
            />
          </div>

          {/* Column types */}
          <div style={{ marginBottom: 16 }}>
            <div style={{ fontSize: 11, color: '#6b7280', marginBottom: 6, textTransform: 'uppercase', letterSpacing: 1 }}>Column types</div>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              {result.columnStats.map(col => (
                <span key={col.name} style={{
                  background: col.type === 'number' ? 'rgba(167,139,250,0.15)' : col.type === 'date' ? 'rgba(52,211,153,0.15)' : 'rgba(107,114,128,0.15)',
                  color: col.type === 'number' ? '#a78bfa' : col.type === 'date' ? '#34d399' : '#9ca3af',
                  borderRadius: 4,
                  padding: '2px 8px',
                  fontSize: 12,
                }}>
                  {col.name} <span style={{ opacity: 0.7 }}>({col.type})</span>
                  {col.numericStats && (
                    <span style={{ marginLeft: 4, opacity: 0.8 }}>
                      μ={col.numericStats.mean}
                    </span>
                  )}
                </span>
              ))}
            </div>
          </div>

          {/* Chart controls */}
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 12, flexWrap: 'wrap' }}>
            <span style={{ fontSize: 12, color: '#6b7280' }}>Chart:</span>
            {(['table', 'bar', 'line', 'pie'] as ChartType[]).map(t => (
              <button key={t} onClick={() => setChartType(t)} style={{
                background: chartType === t ? '#a78bfa' : 'rgba(255,255,255,0.08)',
                color: chartType === t ? '#000' : '#9ca3af',
                border: 'none', borderRadius: 6, padding: '4px 10px',
                cursor: 'pointer', fontSize: 12, fontWeight: 600,
              }}>{t}</button>
            ))}
            <select value={xAxis} onChange={e => setXAxis(e.target.value)} style={{
              background: 'rgba(255,255,255,0.08)', color: '#e5e7eb', border: '1px solid rgba(255,255,255,0.1)',
              borderRadius: 6, padding: '4px 8px', fontSize: 12,
            }}>
              <option value="">X-axis…</option>
              {result.columns.map(c => <option key={c} value={c}>{c}</option>)}
            </select>
            <select value={yAxis} onChange={e => setYAxis(e.target.value)} style={{
              background: 'rgba(255,255,255,0.08)', color: '#e5e7eb', border: '1px solid rgba(255,255,255,0.1)',
              borderRadius: 6, padding: '4px 8px', fontSize: 12,
            }}>
              <option value="">Y-axis…</option>
              {result.columns.map(c => <option key={c} value={c}>{c}</option>)}
            </select>
          </div>

          {/* Chart area */}
          <div style={{ background: 'rgba(0,0,0,0.2)', borderRadius: 10, padding: 12, minHeight: 220, marginBottom: 16 }}>
            {chartType === 'table' ? (
              <div style={{ overflowX: 'auto', maxHeight: 320 }}>
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
                  <thead>
                    <tr>
                      {result.columns.map(c => (
                        <th key={c} style={{ textAlign: 'left', padding: '6px 10px', borderBottom: '1px solid rgba(255,255,255,0.1)', color: '#a78bfa', whiteSpace: 'nowrap' }}>{c}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {result.rows.slice(0, 50).map((row, i) => (
                      <tr key={i}>
                        {result.columns.map(c => (
                          <td key={c} style={{ padding: '4px 10px', borderBottom: '1px solid rgba(255,255,255,0.05)', color: '#d1d5db', whiteSpace: 'nowrap' }}>
                            {String(row[c] || '').slice(0, 60)}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
                {result.rowCount > 50 && (
                  <div style={{ textAlign: 'center', color: '#6b7280', fontSize: 11, padding: 8 }}>
                    Showing 50 of {result.rowCount.toLocaleString()} rows
                  </div>
                )}
              </div>
            ) : chartType === 'bar' ? (
              <ResponsiveContainer width="100%" height={260}>
                <BarChart data={chartData} margin={{ top: 5, right: 20, bottom: 30, left: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="rgba(255,255,255,0.05)" />
                  <XAxis dataKey="name" tick={{ fontSize: 10, fill: '#9ca3af' }} angle={-30} textAnchor="end" height={50} />
                  <YAxis tick={{ fontSize: 10, fill: '#9ca3af' }} />
                  <Tooltip contentStyle={{ background: '#1f2937', border: '1px solid rgba(255,255,255,0.1)', borderRadius: 6, fontSize: 12 }} />
                  <Bar dataKey="value" fill="#a78bfa" radius={[4, 4, 0, 0]} />
                </BarChart>
              </ResponsiveContainer>
            ) : chartType === 'line' ? (
              <ResponsiveContainer width="100%" height={260}>
                <LineChart data={chartData} margin={{ top: 5, right: 20, bottom: 30, left: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="rgba(255,255,255,0.05)" />
                  <XAxis dataKey="name" tick={{ fontSize: 10, fill: '#9ca3af' }} angle={-30} textAnchor="end" height={50} />
                  <YAxis tick={{ fontSize: 10, fill: '#9ca3af' }} />
                  <Tooltip contentStyle={{ background: '#1f2937', border: '1px solid rgba(255,255,255,0.1)', borderRadius: 6, fontSize: 12 }} />
                  <Line type="monotone" dataKey="value" stroke="#a78bfa" strokeWidth={2} dot={{ r: 3, fill: '#a78bfa' }} />
                </LineChart>
              </ResponsiveContainer>
            ) : (
              <ResponsiveContainer width="100%" height={260}>
                <PieChart>
                  <Pie data={pieData} cx="50%" cy="50%" outerRadius={90} dataKey="value" label={({ name, percent }) => `${name} (${(percent * 100).toFixed(0)}%)`} labelLine={false}>
                    {pieData.map((_, i) => <Cell key={i} fill={NUMERIC_COLORS[i % NUMERIC_COLORS.length]} />)}
                  </Pie>
                  <Tooltip contentStyle={{ background: '#1f2937', border: '1px solid rgba(255,255,255,0.1)', borderRadius: 6, fontSize: 12 }} />
                </PieChart>
              </ResponsiveContainer>
            )}
          </div>
        </>
      )}
    </div>
  );
}
