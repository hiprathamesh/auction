import { usePageState } from "../lib/pageState";
import { TeamLogo } from "../components/Brand";
import {
  date,
  money,
  matchPath,
  number,
  playerPath,
  rate,
  seasonCode,
  Empty,
  Ledger,
  Masthead,
  Panel,
  Shell,
  Status,
  Table,
  Tabs,
  useData,
} from "./HubLayout";

function Franchise({ season }) {
  return (
    <span className="hub-franchise">
      <TeamLogo
        teamKey={season.teamId}
        short={season.teamId}
        className="hub-team-logo"
        title={season.teamName}
      />
      <strong>{season.teamName}</strong>
    </span>
  );
}

function ManagerOverview({ seasons, totals }) {
  const record = totals.wins + totals.losses;
  const franchises = new Map();
  for (const season of seasons) {
    const franchise = franchises.get(season.teamId) || {
      ...season,
      seasons: 0,
      trophies: 0,
      wins: 0,
      losses: 0,
    };
    franchise.seasons++;
    franchise.trophies += Number(season.champion);
    franchise.wins += season.wins;
    franchise.losses += season.losses;
    franchises.set(season.teamId, franchise);
  }
  return (
    <div className="hub-stack">
      <div className="archive-overview-grid hub-overview">
        <Panel title="League record">
          <div className="hub-win-record">
            <span>
              <b>{totals.wins}</b> wins
            </span>
            <span>
              <b>{totals.losses}</b> losses
            </span>
          </div>
          {record > 0 && (
            <div className="hub-stacked-bar" aria-hidden="true">
              <span className="bar-wins" style={{ flexGrow: totals.wins }} />
              <span
                className="bar-losses"
                style={{ flexGrow: totals.losses }}
              />
            </div>
          )}
          <Ledger
            entries={[
              ["Decided league matches", number(record)],
              ["Win rate", record ? rate(totals.wins, record, 100) + "%" : "—"],
            ]}
          />
        </Panel>
        <Panel title="Manager record">
          <Ledger
            entries={[
              ["Seasons", totals.seasons],
              ["Titles", totals.trophies],
              ["Franchises managed", totals.teams],
            ]}
          />
        </Panel>
      </div>
      <Panel title="Franchise history">
        {franchises.size ? (
          <Table
            label="Franchise history"
            rowKey="teamId"
            rows={[...franchises.values()]}
            columns={[
              ["Franchise", (season) => <Franchise season={season} />],
              ["Seasons", (season) => season.seasons],
              ["Titles", (season) => season.trophies],
              ["Wins", (season) => season.wins],
              ["Losses", (season) => season.losses],
            ]}
          />
        ) : (
          <Empty>No linked seasons yet.</Empty>
        )}
      </Panel>
    </div>
  );
}

function ManagerMatchRecords({ seasons }) {
  const opponents = new Map();
  const playoffs = [];
  for (const season of seasons) {
    for (const match of season.results) {
      if (match.playoff)
        playoffs.push({
          ...match,
          seasonId: season.id,
          id: season.id + ":" + match.matchId,
        });
      if (!match.opponentId) continue;
      if (!opponents.has(match.opponentId))
        opponents.set(match.opponentId, {
          id: match.opponentId,
          name: match.opponentName,
          win: 0,
          loss: 0,
          tie: 0,
        });
      opponents.get(match.opponentId)[match.result]++;
    }
  }
  const rows = [...opponents.values()].sort(
    (a, b) =>
      b.win + b.loss + b.tie - (a.win + a.loss + a.tie) ||
      a.name.localeCompare(b.name),
  );
  const outcome = { win: "Won", loss: "Lost", tie: "Tied" };
  return (
    <div className="hub-stack">
      <Panel title="Head-to-head" kicker="AGAINST IDENTIFIED MANAGERS">
        {rows.length ? (
          <Table
            label="Manager head-to-head record"
            rows={rows}
            columns={[
              [
                "Manager",
                (row) => (
                  <a className="hub-data-link" href={"/u/" + row.id}>
                    {row.name || row.id}
                  </a>
                ),
              ],
              ["Played", (row) => row.win + row.loss + row.tie],
              ["Won", (row) => row.win],
              ["Lost", (row) => row.loss],
              ["Tied", (row) => row.tie],
            ]}
          />
        ) : (
          <Empty>No matches against identified managers yet.</Empty>
        )}
      </Panel>
      <Panel
        title="Playoff record"
        aside={
          playoffs.length ? (
            <span>
              {playoffs.filter((match) => match.result === "win").length} wins ·{" "}
              {playoffs.length} matches
            </span>
          ) : null
        }
      >
        {playoffs.length ? (
          <Table
            label="Manager playoff record"
            rows={playoffs}
            columns={[
              ["Season", (row) => seasonCode(row.seasonId)],
              [
                "Round",
                (row) => (
                  <a
                    className="hub-data-link"
                    href={matchPath(row.seasonId, row.matchId)}
                  >
                    {row.stage}
                  </a>
                ),
              ],
              [
                "Opponent",
                (row) =>
                  row.opponentId ? (
                    <a href={"/u/" + row.opponentId}>{row.opponentTeam}</a>
                  ) : (
                    row.opponentTeam || "—"
                  ),
              ],
              ["Result", (row) => outcome[row.result]],
            ]}
          />
        ) : (
          <Empty>No playoff matches recorded yet.</Empty>
        )}
      </Panel>
    </div>
  );
}

function FinishTimeline({ seasons }) {
  return seasons.length ? (
    <ol className="hub-finish-timeline" aria-label="Season finish timeline">
      {[...seasons].reverse().map((season) => (
        <li key={season.id}>
          <a href={"/s/" + season.id}>
            <small>{seasonCode(season.id)}</small>
            <strong>{season.finalFinish?.label || "—"}</strong>
            <span>{season.teamName}</span>
          </a>
        </li>
      ))}
    </ol>
  ) : null;
}

export function UserProfile({ id }) {
  const state = useData("/api/users/" + encodeURIComponent(id));
  const [tab, setTab] = usePageState("tab", "Overview");
  const [selection, setSelection] = usePageState("selection", null);
  if (!state.data) return <Status state={state} />;
  const { seasons, totals } = state.data;
  const latest = seasons[0];
  const squad = seasons.find((season) => season.id === selection) || latest;
  return (
    <Shell>
      <div className="archive-breadcrumb">
        <a href="/s">HUB</a>
        <span>/</span>
        <b>{id}</b>
      </div>
      <Masthead
        label="MANAGER PROFILE"
        title={latest?.displayName || id}
        subtitle={latest?.displayName && latest.displayName !== id ? id : null}
        art={
          latest && (
            <div className="hub-manager-crest">
              <TeamLogo
                teamKey={latest.teamId}
                short={latest.teamId}
                className="hub-team-logo"
                title={latest.teamName}
              />
            </div>
          )
        }
      >
        {latest && (
          <div className="hub-masthead-meta">
            <span>
              Latest franchise <b>{latest.teamName}</b>
            </span>
          </div>
        )}
      </Masthead>
      <Tabs
        label="Manager profile sections"
        tabs={["Overview", "Seasons", "Squads", "Match records"]}
        active={tab}
        onChange={setTab}
      >
        {tab === "Overview" && (
          <div className="hub-stack">
            <ManagerOverview seasons={seasons} totals={totals} />
            {seasons.length > 0 && (
              <Panel title="Season finish timeline">
                <FinishTimeline seasons={seasons} />
              </Panel>
            )}
          </div>
        )}
        {tab === "Match records" && <ManagerMatchRecords seasons={seasons} />}
        {tab === "Seasons" && (
          <Panel title="Season results">
            {seasons.length ? (
              <Table
                label="Manager season results"
                rows={seasons}
                columns={[
                  [
                    "Season",
                    (season) => (
                      <>
                        <a className="hub-data-link" href={"/s/" + season.id}>
                          {seasonCode(season.id)}
                        </a>
                        <small>{date(season.completedAt)}</small>
                      </>
                    ),
                  ],
                  ["Franchise", (season) => <Franchise season={season} />],
                  ["Finish", (season) => season.finalFinish?.label || "—"],
                  ["League W–L", (season) => season.wins + "–" + season.losses],
                  [
                    "Squad",
                    (season) => (
                      <button
                        className="hub-link"
                        type="button"
                        onClick={() => {
                          setSelection(season.id);
                          setTab("Squads");
                        }}
                      >
                        View squad →
                      </button>
                    ),
                  ],
                ]}
              />
            ) : (
              <Empty>No linked seasons yet.</Empty>
            )}
          </Panel>
        )}
        {tab === "Squads" && (
          <Panel title="Squad & playing XI">
            {squad ? (
              <>
                <div className="stats-controls hub-filters">
                  <label>
                    Season
                    <select
                      value={squad.id}
                      onChange={(event) =>
                        setSelection(Number(event.target.value))
                      }
                    >
                      {seasons.map((season) => (
                        <option key={season.id} value={season.id}>
                          {seasonCode(season.id)} · {season.teamName}
                        </option>
                      ))}
                    </select>
                  </label>
                  <a className="hub-link" href={"/s/" + squad.id}>
                    Season scorecards ↗
                  </a>
                </div>
                <div className="hub-squad-summary">
                  <Franchise season={squad} />
                  <span>
                    Top scorer{" "}
                    {squad.topScorer ? (
                      <a
                        className="hub-data-link"
                        href={playerPath(squad.topScorer.id)}
                      >
                        {squad.topScorer.name} · {squad.topScorer.runs} runs
                      </a>
                    ) : (
                      "—"
                    )}
                  </span>
                  <span>
                    Top wicket taker{" "}
                    {squad.topWicketTaker ? (
                      <a
                        className="hub-data-link"
                        href={playerPath(squad.topWicketTaker.id)}
                      >
                        {squad.topWicketTaker.name} ·{" "}
                        {squad.topWicketTaker.wickets} wickets
                      </a>
                    ) : (
                      "—"
                    )}
                  </span>
                </div>
                {squad.squad.length ? (
                  <Table
                    label="Squad and playing XI"
                    rows={[...squad.squad].sort(
                      (a, b) => Number(b.inXi) - Number(a.inXi),
                    )}
                    columns={[
                      [
                        "Player",
                        (player) => (
                          <a
                            className="hub-data-link"
                            href={playerPath(player.id)}
                          >
                            {player.name}
                          </a>
                        ),
                      ],
                      [
                        "Selection",
                        (player) =>
                          player.inXi ? <strong>Playing XI</strong> : "Squad",
                      ],
                      [
                        "Price",
                        (player) =>
                          player.retained ? "Retained" : money(player.price),
                      ],
                      ["Runs", (player) => number(player.runs)],
                      ["Wickets", (player) => number(player.wickets)],
                    ]}
                  />
                ) : (
                  <Empty>No squad was recorded for this season.</Empty>
                )}
              </>
            ) : (
              <Empty>No linked seasons yet.</Empty>
            )}
          </Panel>
        )}
      </Tabs>
    </Shell>
  );
}
