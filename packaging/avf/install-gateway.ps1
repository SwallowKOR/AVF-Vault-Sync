# Run from the extracted Android gateway package with an authorized Android device connected.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$PhoneIP,
    [Parameter(Mandatory)][string]$GuestIP,
    [ValidateRange(1024, 65535)][int]$Port = 7777,
    [string]$Adb = 'adb'
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Assert-PrivateIPv4([string]$Value) {
    $ip = $null
    if ($Value -notmatch '^(?:[0-9]{1,3}\.){3}[0-9]{1,3}$' -or
        ![Net.IPAddress]::TryParse($Value, [ref]$ip) -or $ip.ToString() -cne $Value) {
        throw 'Use a numeric private IPv4 address in dotted-decimal form.'
    }
    $octets = $ip.GetAddressBytes()
    if ($octets[0] -ne 10 -and
        !($octets[0] -eq 172 -and $octets[1] -ge 16 -and $octets[1] -le 31) -and
        !($octets[0] -eq 192 -and $octets[1] -eq 168)) {
        throw 'The phone and guest addresses must be private IPv4 addresses.'
    }
}

Assert-PrivateIPv4 $PhoneIP
Assert-PrivateIPv4 $GuestIP
if ($PhoneIP -ceq $GuestIP) { throw 'Use different addresses for the phone and Debian guest.' }
$files = @('avf-gateway-arm64','gateway.sh')
$digests = foreach ($name in $files) {
    $file = Get-Item -LiteralPath (Join-Path $PSScriptRoot $name)
    if ($file.PSIsContainer -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw "Expected a regular file named $name beside this script."
    }
    (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
}
$adbTool = (Get-Command -Name $Adb -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
$deviceSerial = (& $adbTool get-serialno | Out-String).Trim()
if ($LASTEXITCODE -ne 0 -or $deviceSerial -notmatch '^[A-Za-z0-9][A-Za-z0-9._:-]*$' -or $deviceSerial -eq 'unknown') {
    throw 'Select one authorized Android device. With multiple devices, set ANDROID_SERIAL to its adb serial.'
}

function Invoke-GatewayShell([string]$Script, [string[]]$ArgumentList) {
    # ADB forwards stdin to sh. Preserve LF lines with Windows PowerShell as well as PowerShell 7.
    $body = $Script.Replace("`r",'') + "`n# end"
    $result = $body | & $adbTool -s $deviceSerial shell -T sh -s -- @ArgumentList
    if ($LASTEXITCODE -ne 0) { throw "The Android gateway operation failed (adb exit $LASTEXITCODE)." }
    $result
}

$destination = '/data/local/tmp/avf-vault-sync-gateway'
$stage = $null
try {
    $status = Invoke-GatewayShell @'
set -eu
dir=$1
if [ -L "$dir" ]; then echo "The gateway directory is a symbolic link." >&2; exit 1; fi
if [ -d "$dir" ]; then echo existing
elif [ -e "$dir" ]; then echo "The gateway path is already in use." >&2; exit 1
else echo new; fi
'@ @($destination)
    if ($status -ceq 'new') {
        $candidate = Invoke-GatewayShell 'umask 077; mktemp -d /data/local/tmp/avf-gateway-stage.XXXXXXXX' @()
        if ($candidate -cnotmatch '^/data/local/tmp/avf-gateway-stage\.[A-Za-z0-9]{8}$') {
            throw 'ADB did not return the private staging directory.'
        }
        $stage = $candidate
        foreach ($name in $files) {
            & $adbTool -s $deviceSerial push (Join-Path $PSScriptRoot $name) "$stage/$name"
            if ($LASTEXITCODE -ne 0) { throw "Could not upload $name to the new staging directory." }
        }
        Invoke-GatewayShell @'
set -eu
stage=$1; dest=$2
cd "$stage"
printf '%s  avf-gateway-arm64\n%s  gateway.sh\n' "$3" "$4" | sha256sum -c -
chmod 700 avf-gateway-arm64 gateway.sh
# -T prevents nesting inside an existing directory; -n preserves a concurrently installed directory.
mv -nT "$stage" "$dest"
'@ @($stage,$destination,$digests[0],$digests[1])
    } elseif ($status -cne 'existing') {
        throw 'Unexpected gateway directory status.'
    }

    Invoke-GatewayShell @'
set -eu
dir=$1
if [ -L "$dir" ] || [ ! -d "$dir" ]; then echo "Expected the project gateway directory." >&2; exit 1; fi
cd "$dir"
for item in * .[!.]* ..?*; do
    [ -e "$item" ] || [ -L "$item" ] || continue
    case "$item" in
        avf-gateway-arm64|gateway.sh|gateway.log|gateway.pid) ;;
        *) echo "Unexpected files in the existing gateway directory. Choose a clean installation before retrying." >&2; exit 1 ;;
    esac
    [ ! -L "$item" ] && [ -f "$item" ] || { echo "Unexpected gateway file type." >&2; exit 1; }
done
printf '%s  avf-gateway-arm64\n%s  gateway.sh\n' "$2" "$3" | sha256sum -c -
sh ./gateway.sh start "$4" "$5"
'@ @($destination,$digests[0],$digests[1],"${PhoneIP}:$Port","${GuestIP}:$Port")
} finally {
    if ($stage) {
        Invoke-GatewayShell @'
set -eu
stage=$1
if [ -d "$stage" ] && [ ! -L "$stage" ]; then
    rm -f -- "$stage/avf-gateway-arm64" "$stage/gateway.sh"
    rmdir -- "$stage"
fi
'@ @($stage)
    }
}
$quotedAdb = "'" + $adbTool.Replace("'","''") + "'"
Write-Output "Status: & $quotedAdb -s $deviceSerial shell sh $destination/gateway.sh status"
Write-Output "Stop:   & $quotedAdb -s $deviceSerial shell sh $destination/gateway.sh stop"
