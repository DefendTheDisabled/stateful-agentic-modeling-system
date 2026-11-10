# Component evidence only. Harness path is an explicit input, not a disposable-checkout test dependency.
param([Parameter(Mandatory)][string]$HarnessRoot)
$ErrorActionPreference='Stop'
. (Join-Path $HarnessRoot 'daemons.ps1')
$manifestPath=Join-Path $PSScriptRoot '..\..\..\scripts\v2\h4\sams-owner-manifest.json'
$manifest=Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json -AsHashtable
$template=Get-Content -LiteralPath (Join-Path $HarnessRoot 'sanctioned-daemons\cp-stm-107-s4-shared.json') -Raw | ConvertFrom-Json -AsHashtable
$rules=@(DaemonRules $manifest $manifestPath (Get-FileHash -LiteralPath $manifestPath).Hash)
if($rules.Count -ne 13 -or $template.sanctionedDaemons.Count -ne 13){throw 'Expected exactly 13 declarations'}
$positive=0;$negative=0
foreach($row in $manifest.sanctionedDaemons){
  $expected=@($template.sanctionedDaemons|Where-Object name -CEQ $row.name)
  if($expected.Count -ne 1 -or $expected[0].image -cne $row.image -or $expected[0].maxIdleMs -ne $row.maxIdleMs -or $expected[0].argv.Count -ne $row.argv.Count){throw "Template mismatch: $($row.name)"}
  for($i=0;$i -lt $row.argv.Count;$i++){if($row.argv[$i] -cne $expected[0].argv[$i]){throw "Template argv mismatch: $($row.name)[$i]"}}
  $arguments=@(foreach($arg in $row.argv){
    if(-not $arg.StartsWith('/')){$arg;continue}
    if($arg.Contains('pipe')){'\\.\pipe\sams-broker-'+('a'*32)+'-'+('b'*32)}
    elseif($arg.Contains('^sams-')){'sams-'+('a'*32)}
    elseif($arg.Contains('[1-9]')){'1234'}
    else{$arg.Substring(2,$arg.Length-4).Replace('\\','\').Replace('\.','.').Replace('[0-9a-f]{8}','1234abcd').Replace('bn[0-9a-z]+','bn2')}
  })
  $hits=@(DaemonMatch $rules $row.image $arguments 'C:\ai-work\testing\_test-runs\cp107-s04d-shape-only')
  if($hits.Count -ne 1 -or $hits[0].name -cne $row.name){throw "Positive failed: $($row.name)"};$positive++
  foreach($bad in @(@{image=$row.image+'.wrong';argv=$arguments},@{image=$row.image;argv=@($arguments)+'unsanctioned'})){
    if(@(DaemonMatch $rules $bad.image $bad.argv '').Count){throw "Confusable accepted: $($row.name)"};$negative++
  }
  for($i=0;$i -lt $row.argv.Count;$i++){
    if(-not $row.argv[$i].StartsWith('/')){continue}
    $bad=[string[]]$arguments.Clone();$bad[$i]+="`n"
    if(@(DaemonMatch $rules $row.image $bad '').Count){throw "Trailing newline accepted: $($row.name)[$i]"};$negative++
  }
}
@{schema='CP-stm-107 S04d';positive=$positive;negative=$negative;templateEqual=13;manifestSha256=(Get-FileHash -LiteralPath $manifestPath).Hash;harness=(git -C $HarnessRoot rev-parse HEAD)} | ConvertTo-Json -Compress
