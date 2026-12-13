# The selected metrics have no free-form CSV fields (only integer/simple-token tags).
BEGIN { FS=","; OFS="\t" }
NR == 1 {
  for (i=1; i<=NF; i++) col[$i]=i
  if (!col["metric_name"] || !col["timestamp"] || !col["metric_value"] || !col["scenario"] || !col["extra_tags"]) exit 2
  next
}
{
  m=$(col["metric_name"]); scenario=$(col["scenario"])
  if (m !~ /^pilot_/ && !(scenario=="reader" && m=="dropped_iterations")) next
  t=$(col["timestamp"]); v=$(col["metric_value"]); tags=$(col["extra_tags"])
  gsub(/^"|"$/, "", tags)
  if (t !~ /^[0-9]+$/ || v !~ /^[0-9]+([.][0-9]+)?([eE][-+]?[0-9]+)?$/ || tags !~ /^[a-z0-9_=&-]*$/) exit 2
  print "PHASE", m, t, v, scenario, tags
}
END { if (!NR) exit 2 }
